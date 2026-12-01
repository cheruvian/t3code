import {
  type EnvironmentId,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsStatusAccumulatedResult,
  type VcsStatusInput,
  type VcsRefreshStatusResult,
  WS_METHODS,
} from "@t3tools/contracts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import * as Duration from "effect/Duration";
import * as Schedule from "effect/Schedule";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  request,
  requestGuarded,
  subscribe,
  EnvironmentRpcUnavailableError,
  type EnvironmentRpcFailure,
  subscribeVcsBranch,
  refreshVcsBranch,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import {
  vcsCommandConcurrency,
  vcsCommandScheduler,
  vcsRefreshCommandScheduler,
} from "./vcsCommandScheduler.ts";
import {
  invalidateCachedVcsRefs,
  invalidateCachedVcsRefsIfChanged,
  vcsRefsCacheStateAtom,
  withVcsRefsPersistenceLock,
} from "./vcsRefInvalidation.ts";

// Share freshness across search and pagination keys, but keep it local to this registry.
const serverRefsRevisionAtom = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));

type VcsRefsTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly cwd: string };
};

const OFFLINE_BRANCH_LIST_LIMIT = 100;
// Rows retain their rendered status; release live work with the last consumer.
const VCS_STATUS_IDLE_TTL_MS = 0;

export interface VcsStatusDemand {
  readonly demand: "local" | "remote";
  readonly target: {
    readonly environmentId: EnvironmentId;
    readonly input: VcsStatusInput;
  };
}

export function selectVcsStatusAtomForDemand<A>(
  families: {
    readonly status: (target: VcsStatusDemand["target"]) => A;
    readonly remoteStatus: (target: VcsStatusDemand["target"]) => A;
  },
  request: VcsStatusDemand,
): A {
  return request.demand === "remote"
    ? families.remoteStatus(request.target)
    : families.status(request.target);
}

type VcsListRefsRefreshError =
  | EnvironmentRpcFailure<typeof WS_METHODS.vcsListRefs>
  | EnvironmentRpcUnavailableError;

type VcsListRefsFailureHandler = (error: VcsListRefsRefreshError) => Effect.Effect<void>;

function normalizeVcsStatusTarget(target: {
  readonly environmentId: EnvironmentId;
  readonly input: VcsStatusInput;
}) {
  return {
    environmentId: target.environmentId,
    input: { cwd: target.input.cwd.trim() },
  };
}

function normalizeVcsListRefsInput(input: VcsListRefsInput): VcsListRefsInput {
  return {
    cwd: input.cwd.trim(),
    ...(input.query === undefined ? {} : { query: input.query.trim() }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    ...(input.includeMatchingRemoteRefs === undefined
      ? {}
      : { includeMatchingRemoteRefs: input.includeMatchingRemoteRefs }),
    ...(input.refKind === undefined ? {} : { refKind: input.refKind }),
    ...(input.refresh === undefined ? {} : { refresh: input.refresh }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  };
}

function canPersistVcsRefsCache(input: VcsListRefsInput): boolean {
  return (
    input.query === undefined &&
    input.cursor === undefined &&
    input.includeMatchingRemoteRefs === undefined &&
    input.refKind === undefined &&
    input.limit === OFFLINE_BRANCH_LIST_LIMIT
  );
}

export const commitVcsRefsRefresh = Effect.fn("CachedVcsRefsState.commitRefresh")(function* (
  registry: AtomRegistry.AtomRegistry,
  cache: Persistence.EnvironmentCacheStore["Service"],
  input: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly refs: VcsListRefsResult;
    readonly expectedRevision: number;
    readonly persist: boolean;
  },
) {
  return yield* withVcsRefsPersistenceLock(
    input.environmentId,
    Effect.gen(function* () {
      const stateAtom = vcsRefsCacheStateAtom({ environmentId: input.environmentId });
      const state = registry.get(stateAtom);
      if (state.revision !== input.expectedRevision) {
        return false;
      }
      let persistedCacheReadable = state.persistedCacheReadable;
      if (input.persist) {
        if (!persistedCacheReadable) {
          persistedCacheReadable = yield* cache.clearVcsRefs(input.environmentId).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not recover invalidated cached Git refs.").pipe(
                Effect.annotateLogs({
                  environmentId: input.environmentId,
                  cwd: input.cwd,
                  ...safeErrorLogAttributes(error),
                }),
                Effect.as(false),
              ),
            ),
          );
        }
        yield* cache.saveVcsRefs(input.environmentId, input.cwd, input.refs).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not persist cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId: input.environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
            ),
          ),
        );
        if (persistedCacheReadable !== state.persistedCacheReadable) {
          registry.update(stateAtom, (current) =>
            current.revision === input.expectedRevision
              ? { ...current, persistedCacheReadable }
              : current,
          );
        }
      }
      return true;
    }),
  );
});

/**
 * Retains the last unfiltered branch-list response for the new-task picker.
 * Filtered or paginated lists intentionally stay live-only: treating a
 * partial result as a complete offline list would make branch selection
 * misleading.
 */
export const makeCachedVcsRefsChanges = Effect.fn("CachedVcsRefsState.makeChanges")(function* (
  rawInput: VcsListRefsInput,
  expectedRevision?: number,
  registry?: AtomRegistry.AtomRegistry,
  persistedCacheReadable = true,
  onRefreshFailure: VcsListRefsFailureHandler = () => Effect.void,
) {
  const input = normalizeVcsListRefsInput(rawInput);
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const environmentId = supervisor.target.environmentId;
  const persistCache = canPersistVcsRefsCache(input);
  const readCache = persistCache && input.refresh !== true;
  const cached =
    readCache && persistedCacheReadable
      ? yield* cache.loadVcsRefs(environmentId, input.cwd).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
              Effect.as(Option.none<VcsListRefsResult>()),
            ),
          ),
        )
      : Option.none<VcsListRefsResult>();
  const refresh = Effect.fn("CachedVcsRefsState.refresh")(function* () {
    const revisionAtom = serverRefsRevisionAtom(
      `${environmentId.length}:${environmentId}${input.cwd}`,
    );
    const bypassServerSnapshot =
      expectedRevision !== undefined &&
      registry !== undefined &&
      expectedRevision > registry.get(revisionAtom);
    const refs = yield* request(
      WS_METHODS.vcsListRefs,
      bypassServerSnapshot ? { ...input, refresh: true } : input,
    ).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
    const persist = cache.saveVcsRefs(environmentId, input.cwd, refs).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist cached Git refs.").pipe(
          Effect.annotateLogs({
            environmentId,
            cwd: input.cwd,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
    if (expectedRevision === undefined || registry === undefined) {
      if (persistCache) yield* persist;
      return Option.some(refs);
    }
    const committed = yield* commitVcsRefsRefresh(registry, cache, {
      environmentId,
      cwd: input.cwd,
      refs,
      expectedRevision,
      persist: persistCache,
    });
    if (committed && bypassServerSnapshot) registry.set(revisionAtom, expectedRevision);
    return committed ? Option.some(refs) : Option.none<VcsListRefsResult>();
  });

  const cachedRefs = Stream.fromEffect(Effect.succeed(cached)).pipe(
    Stream.filterMap((refs) =>
      Option.match(refs, {
        onNone: () => Result.failVoid,
        onSome: Result.succeed,
      }),
    ),
  );
  const refreshedRefs = Stream.zipLatest(
    SubscriptionRef.changes(supervisor.state),
    SubscriptionRef.changes(supervisor.session),
  ).pipe(
    Stream.map(([connection, session]) =>
      connection.phase === "connected" && Option.isSome(session)
        ? { generation: connection.generation, session: session.value }
        : null,
    ),
    Stream.changesWith(
      (left, right) => left?.generation === right?.generation && left?.session === right?.session,
    ),
    Stream.switchMap((connection) =>
      connection === null
        ? Stream.empty
        : Stream.fromEffect(
            refresh().pipe(
              // Session removal can precede switchMap cancelling this refresh.
              Effect.catchTags({ EnvironmentRpcUnavailableError: () => Effect.never }),
              Effect.tapError((error) =>
                Effect.logWarning("Could not refresh Git refs.").pipe(
                  Effect.annotateLogs({
                    environmentId,
                    cwd: input.cwd,
                    ...safeErrorLogAttributes(error),
                  }),
                ),
              ),
              Effect.retry({
                schedule: Schedule.exponential("1 second").pipe(
                  Schedule.modifyDelay(({ duration }) =>
                    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                  ),
                ),
                while: (error) =>
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  String(error._tag) === "VcsProcessExitError",
              }),
            ),
          ).pipe(
            Stream.catch((error) => Stream.fromEffect(onRefreshFailure(error)).pipe(Stream.drain)),
            Stream.filterMap((refs) =>
              Option.match(refs, {
                onNone: () => Result.failVoid,
                onSome: Result.succeed,
              }),
            ),
          ),
    ),
  );

  return Stream.concat(cachedRefs, refreshedRefs);
});

function cachedVcsRefsChanges(
  environmentId: EnvironmentId,
  input: VcsListRefsInput,
  expectedRevision: number,
  persistedCacheReadable: boolean,
  onRefreshFailure?: VcsListRefsFailureHandler,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* makeCachedVcsRefsChanges(
          input,
          expectedRevision,
          registry,
          persistedCacheReadable,
          onRefreshFailure,
        );
      }),
    ),
  );
}

export function createVcsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  /**
   * One flat family on purpose: families hold entries via WeakRef, so a nested
   * per-environment family can be collected between lookups, dropping every
   * cached page atom and collapsing paginated ref lists mid-scroll.
   */
  const listRefsFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, VcsListRefsInput];
    return runtime
      .atom((get) => {
        const state = get(vcsRefsCacheStateAtom({ environmentId }));
        return cachedVcsRefsChanges(
          environmentId,
          input,
          state.revision,
          state.persistedCacheReadable,
          (error) =>
            Effect.sync(() =>
              get.setSelf(
                AsyncResult.failWithPrevious(error, {
                  previous: get.self<AsyncResult.AsyncResult<VcsListRefsResult, unknown>>(),
                }),
              ),
            ),
        );
      })
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:vcs:list-refs:${key}`));
  });
  const listRefs = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: VcsListRefsInput;
  }) =>
    listRefsFamily(JSON.stringify([target.environmentId, normalizeVcsListRefsInput(target.input)]));
  const invalidateRefs = (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
    invalidateCachedVcsRefs(registry, {
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    });

  const createStatusFamily = (includeRemote: boolean, label: string) => {
    const family = createEnvironmentSubscriptionAtomFamily(runtime, {
      label,
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsStatus>) =>
        subscribe(WS_METHODS.subscribeVcsStatus, input, {
          onExpectedFailure: () =>
            Effect.logWarning("VCS status subscription failed; waiting for the next RPC session.", {
              includeRemote,
            }),
        }).pipe(
          Stream.mapAccum(
            () => null as VcsStatusAccumulatedResult | null,
            (current, event) => {
              const next = applyGitStatusStreamEvent(current, event);
              return [next, [next]] as const;
            },
          ),
        ),
    });
    return (target: { readonly environmentId: EnvironmentId; readonly input: VcsStatusInput }) => {
      const normalized = normalizeVcsStatusTarget(target);
      return family({
        environmentId: normalized.environmentId,
        input: { ...normalized.input, includeRemote },
      });
    };
  };
  const refreshStatusInvalidation = {
    onStart: (target: VcsRefsTarget, registry: AtomRegistry.AtomRegistry) =>
      registry.get(vcsRefsCacheStateAtom(target)).revision,
    onSuccess: (
      target: VcsRefsTarget,
      registry: AtomRegistry.AtomRegistry,
      result: VcsRefreshStatusResult,
      startedAtRevision: number | undefined,
    ) =>
      invalidateCachedVcsRefsIfChanged(
        registry,
        { environmentId: target.environmentId, cwd: target.input.cwd },
        result.refsDigest,
        startedAtRevision,
      ),
    onSettled: (
      target: VcsRefsTarget,
      registry: AtomRegistry.AtomRegistry,
      exit: Exit.Exit<VcsRefreshStatusResult, unknown>,
    ) => (Exit.isSuccess(exit) ? Effect.void : invalidateRefs(target, registry)),
  };

  return {
    listRefs,
    readRefs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:read-refs",
      tag: WS_METHODS.vcsListRefs,
    }),
    branch: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:vcs:branch",
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsBranch>) =>
        subscribeVcsBranch(input),
    }),
    refreshBranch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-branch",
      tag: WS_METHODS.vcsRefreshBranch,
      execute: refreshVcsBranch,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
    }),
    status: createStatusFamily(false, "environment-data:vcs:status"),
    remoteStatus: createStatusFamily(true, "environment-data:vcs:remote-status"),
    localStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:local-status",
      tag: WS_METHODS.vcsLocalStatus,
    }),
    hasWorkingTreeChanges: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:has-working-tree-changes",
      tag: WS_METHODS.vcsHasWorkingTreeChanges,
    }),
    pull: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:pull",
      tag: WS_METHODS.vcsPull,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    refreshStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-status",
      tag: WS_METHODS.vcsRefreshStatus,
      scheduler: vcsRefreshCommandScheduler,
      concurrency: vcsCommandConcurrency,
      ...refreshStatusInvalidation,
    }),
    // Outside the serial queue: it only reads status, and a checkout picked right after opening
    // the picker must not wait behind that read.
    refreshLocalStatusForPicker: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-local-status-for-picker",
      tag: WS_METHODS.vcsRefreshStatus,
      execute: (input: { readonly cwd: string }) =>
        requestGuarded(WS_METHODS.vcsRefreshStatus, { cwd: input.cwd, localOnly: true }),
      ...refreshStatusInvalidation,
    }),
    createWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-worktree",
      tag: WS_METHODS.vcsCreateWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    // Live stages of a bootstrap worktree setup. Null until the server begins
    // tracking, then a snapshot per change, then null again after the setup
    // is dropped. Short TTL so a closed thread releases its subscription.
    worktreeSetup: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:vcs:worktree-setup",
      tag: WS_METHODS.subscribeWorktreeSetup,
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
    }),
    cancelWorktreeSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:cancel-worktree-setup",
      tag: WS_METHODS.worktreeSetupCancel,
    }),
    removeWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:remove-worktree",
      tag: WS_METHODS.vcsRemoveWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    removeConfirmedWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:remove-confirmed-worktree",
      tag: WS_METHODS.vcsRemoveConfirmedWorktree,
    }),
    removeSettledWorktrees: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:remove-settled-worktrees",
      tag: WS_METHODS.vcsRemoveSettledWorktrees,
      scheduler: vcsCommandScheduler,
    }),
    createRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-ref",
      tag: WS_METHODS.vcsCreateRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    switchRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:switch-ref",
      tag: WS_METHODS.vcsSwitchRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    init: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:init",
      tag: WS_METHODS.vcsInit,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
  };
}

export * from "./gitActions.ts";
export * from "./vcsAction.ts";
export * from "./vcsRef.ts";
export * from "./vcsStatusRevalidation.ts";
