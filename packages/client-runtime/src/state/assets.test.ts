import { describe, expect, it } from "@effect/vitest";
import {
  type AssetCreateUrlResult,
  type AssetResource,
  type ServerConfig,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceContextNotFoundError,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { resolveMediaSource } from "../mediaSource.ts";
import type * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  ASSET_URL_MAX_IN_FLIGHT,
  makeRevisionedAssetUrlFamily,
  createAssetEnvironmentAtoms,
  isAssetUrlRefused,
  retainShownAssetUrl,
  createProjectFaviconUrlAtomFamily,
  InvalidAssetCollectionKeyError,
  parseAssetCollectionKey,
} from "./assets.ts";

describe("asset collection keys", () => {
  it("preserves malformed JSON and its native cause", () => {
    const key = "not-json";
    let error: unknown;

    try {
      parseAssetCollectionKey(key);
    } catch (cause) {
      error = cause;
    }

    expect(error).toBeInstanceOf(InvalidAssetCollectionKeyError);
    expect(error).toMatchObject({ key, cause: expect.any(SyntaxError) });
  });

  it("rejects invalid asset collection shapes", () => {
    const key = JSON.stringify(["environment-1", [{ _tag: "unknown" }]]);

    expect(() => parseAssetCollectionKey(key)).toThrowError(InvalidAssetCollectionKeyError);
  });
});

describe("createAssetEnvironmentAtoms", () => {
  it.effect.each([
    { name: "missing video", path: "/tmp/clip.mp4", fallback: true },
    { name: "literal filename characters", path: "/tmp/frame#one?two.png", fallback: true },
    { name: "windows path", path: "C:\\Users\\demo\\clip.mp4", fallback: true },
    { name: "inspection failure", path: "/tmp/clip.mp4", error: "inspection", fallback: true },
    { name: "foreign thread", path: "/tmp/clip.mp4", error: "context", fallback: true },
    { name: "remote success", path: "/tmp/clip.mp4", success: true },
    { name: "relative path", path: "clip.mp4" },
    { name: "no primary", path: "/tmp/clip.mp4", primary: "none" },
    { name: "primary reconnect", path: "/tmp/frame.png", primary: "reconnecting" },
    { name: "same environment", path: "/tmp/clip.mp4", primary: "same" },
    { name: "non-media", path: "/tmp/report.html" },
    { name: "authorization failure", path: "/tmp/clip.mp4", error: "auth" },
  ])("uses the correct environment for $name", (scenario) =>
    Effect.gen(function* () {
      const remoteId = EnvironmentId.make("remote");
      const localId = EnvironmentId.make("local");
      const resource = {
        _tag: "media-file" as const,
        threadId: ThreadId.make("foreign-thread"),
        path: scenario.path,
      };
      const error =
        scenario.error === "auth"
          ? new EnvironmentAuthorizationError({
              message: "denied",
              requiredScope: "orchestration:read",
            })
          : scenario.error === "inspection"
            ? new AssetWorkspaceAssetInspectionError({ resource, cause: new Error("unreadable") })
            : scenario.error === "context"
              ? new AssetWorkspaceContextNotFoundError({ resource })
              : new AssetWorkspaceAssetNotFoundError({ resource });
      const calls: EnvironmentId[] = [];
      const supervisors = new Map<
        EnvironmentId,
        EnvironmentSupervisor.EnvironmentSupervisor["Service"]
      >();
      for (const environmentId of [remoteId, localId]) {
        const client = {
          [WS_METHODS.assetsCreateUrl]: () => {
            calls.push(environmentId);
            return environmentId === remoteId && !scenario.success
              ? Effect.fail(error)
              : Effect.succeed({
                  relativeUrl: `/api/assets/${environmentId}/media`,
                  expiresAt: 999999,
                });
          },
        } as unknown as WsRpcProtocolClient;
        const session = { client } as RpcSession.RpcSession;
        supervisors.set(
          environmentId,
          EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: new PrimaryConnectionTarget({
              environmentId,
              label: environmentId,
              httpBaseUrl: `https://${environmentId}.test`,
              wsBaseUrl: `wss://${environmentId}.test`,
            }),
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              phase: "connected" as const,
            }),
            session: yield* SubscriptionRef.make(Option.some(session)),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          }),
        );
      }
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (id, effect) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(id)!,
          ),
        followStream: (id, stream) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(id)!,
          ),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const localTarget = {
        environmentId: scenario.primary === "same" ? remoteId : localId,
        httpBaseUrl: "https://local.test",
      };
      const localEnvironment = Atom.make<typeof localTarget | null>(
        scenario.primary === "none" || scenario.primary === "reconnecting" ? null : localTarget,
      );
      const assets = createAssetEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments)),
        localEnvironment,
      );
      const query = assets.createUrl({ environmentId: remoteId, input: { resource } });
      const result = AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });
      if (scenario.fallback || scenario.success) {
        expect((yield* result).relativeUrl).toBe(
          scenario.fallback
            ? "https://local.test/api/assets/local/media"
            : "/api/assets/remote/media",
        );
      } else {
        expect(yield* Effect.flip(result)).toEqual(error);
      }
      expect(calls).toEqual(scenario.fallback ? [remoteId, localId] : [remoteId]);
      if (scenario.primary === "reconnecting") {
        registry.set(localEnvironment, localTarget);
        expect((yield* result).relativeUrl).toBe("https://local.test/api/assets/local/media");
        expect(calls).toEqual([remoteId, remoteId, localId]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { batch: true, count: 40, environments: 1, expectedBatches: 1 },
    { batch: true, count: 130, environments: 1, expectedBatches: 3 },
    { batch: true, count: 40, environments: 2, expectedBatches: 2 },
    { batch: false, count: 40, environments: 1, expectedBatches: 0 },
    { batch: true, count: 40, environments: 1, expectedBatches: 2, mixedPermissions: true },
  ])("batches collections with bounded requests and independent errors: %j", (scenario) =>
    Effect.gen(function* () {
      const mixedPermissions = "mixedPermissions" in scenario && scenario.mixedPermissions;
      const calls: Array<{ environmentId: EnvironmentId; count: number }> = [];
      const singles: string[] = [];
      const supervisors = new Map<
        EnvironmentId,
        EnvironmentSupervisor.EnvironmentSupervisor["Service"]
      >();
      const resolve = (resource: AssetResource) =>
        resource._tag === "attachment" && resource.attachmentId === "5"
          ? Result.fail(new AssetWorkspaceAssetNotFoundError({ resource }))
          : Result.succeed({
              relativeUrl: `/api/assets/${resource._tag === "attachment" ? resource.attachmentId : "file"}`,
              expiresAt: 999999,
            });
      for (let i = 0; i < scenario.environments; i++) {
        const environmentId = EnvironmentId.make(`environment-${i}`);
        const client = {
          [WS_METHODS.assetsCreateUrls]: ({ resources }: { resources: readonly AssetResource[] }) =>
            Effect.sync(() => {
              calls.push({ environmentId, count: resources.length });
              return resources.map(resolve);
            }).pipe(
              Effect.filterOrFail(
                () =>
                  !(
                    mixedPermissions && resources.some((resource) => resource._tag === "media-file")
                  ),
                () =>
                  new EnvironmentAuthorizationError({
                    message: "denied",
                    requiredScope: "orchestration:read",
                  }),
              ),
            ),
          [WS_METHODS.assetsCreateUrl]: ({ resource }: { resource: AssetResource }) => {
            singles.push(environmentId);
            return Effect.fromResult(resolve(resource));
          },
        } as unknown as WsRpcProtocolClient;
        supervisors.set(
          environmentId,
          EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: new PrimaryConnectionTarget({
              environmentId,
              label: environmentId,
              httpBaseUrl: `https://${environmentId}.test`,
              wsBaseUrl: `wss://${environmentId}.test`,
            }),
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              phase: "connected",
            }),
            session: yield* SubscriptionRef.make(
              Option.some({
                client,
                initialConfig: Effect.succeed({
                  environment: { capabilities: { assetUrlBatches: scenario.batch } },
                } as ServerConfig),
              } as unknown as RpcSession.RpcSession),
            ),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          }),
        );
      }
      const environments = EnvironmentRegistry.EnvironmentRegistry.of({
        run: (id, effect) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(id)!,
          ),
        followStream: (id, stream) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(id)!,
          ),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const assets = createAssetEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments)),
      );
      const results = yield* Effect.forEach(
        Array.from({ length: scenario.count }, (_, i) => i),
        (i) => {
          const query = assets.createUrl({
            environmentId: EnvironmentId.make(`environment-${i % scenario.environments}`),
            input: {
              resource:
                mixedPermissions && i % 2 === 1
                  ? {
                      _tag: "media-file",
                      threadId: ThreadId.make("thread"),
                      path: `/file-${i}.png`,
                    }
                  : { _tag: "attachment", attachmentId: String(i) },
            },
          });
          return AtomRegistry.getResult(registry, query, { suspendOnWaiting: true }).pipe(
            Effect.result,
          );
        },
        { concurrency: "unbounded" },
      );
      expect(results[5]).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: mixedPermissions
            ? "EnvironmentAuthorizationError"
            : "AssetWorkspaceAssetNotFoundError",
        },
      });
      expect(results[6]).toMatchObject({
        _tag: "Success",
        success: { relativeUrl: "/api/assets/6" },
      });
      expect(calls).toHaveLength(scenario.expectedBatches);
      expect(calls.every((call) => call.count <= 64)).toBe(true);
      expect(singles).toHaveLength(scenario.batch ? 0 : scenario.count);
    }).pipe(Effect.scoped),
  );

  it("keys asset URL queries by environment and resource", () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry,
      never
    >;
    const assets = createAssetEnvironmentAtoms(runtime);
    const environmentId = EnvironmentId.make("environment-1");
    const originalTarget = {
      environmentId,
      input: {
        resource: {
          _tag: "project-favicon" as const,
          cwd: "/repo/original",
        },
      },
    };

    expect(assets.createUrl(originalTarget)).toBe(
      assets.createUrl({
        environmentId,
        input: {
          resource: {
            _tag: "project-favicon",
            cwd: "/repo/original",
          },
        },
      }),
    );
    expect(
      assets.createUrl({
        environmentId,
        input: {
          resource: {
            _tag: "project-favicon",
            cwd: "/repo/next",
          },
        },
      }),
    ).not.toBe(assets.createUrl(originalTarget));
    expect(
      assets.createUrl({
        environmentId,
        input: {
          resource: {
            _tag: "project-favicon",
            cwd: "/repo/original",
            path: "brand/icon.svg",
          },
        },
      }),
    ).not.toBe(assets.createUrl(originalTarget));
    expect(
      assets.createUrl({
        environmentId: EnvironmentId.make("environment-2"),
        input: originalTarget.input,
      }),
    ).not.toBe(assets.createUrl(originalTarget));
  });

  it("keys collections while preserving independent resource queries", () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry,
      never
    >;
    const assets = createAssetEnvironmentAtoms(runtime);
    const environmentId = EnvironmentId.make("environment-1");
    const resources = [
      { _tag: "attachment" as const, attachmentId: "attachment-1" },
      { _tag: "attachment" as const, attachmentId: "attachment-2" },
    ];

    expect(assets.createUrls({ environmentId, resources })).toBe(
      assets.createUrls({
        environmentId,
        resources: resources.map((resource) => ({ ...resource })),
      }),
    );
    expect(
      assets.createUrls({
        environmentId,
        resources: [...resources].toReversed(),
      }),
    ).not.toBe(assets.createUrls({ environmentId, resources }));
  });
});
describe("project favicon URL cache", () => {
  it("does not reuse another environment, workspace, or selected icon's cached URL", () => {
    const registry = AtomRegistry.make();
    const result = Atom.make<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>(
      AsyncResult.success({
        expiresAt: 4_000_000_000_000,
        relativeUrl: "/api/assets/token/icon.svg",
      }),
    );
    const favicon = createProjectFaviconUrlAtomFamily({
      createUrl: () => result,
      preparedConnection: () => Atom.make(Option.some({ httpBaseUrl: "https://remote.test" })),
    });
    const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
    const unmount = registry.mount(favicon(target));
    try {
      expect(registry.get(favicon(target))).toBe("https://remote.test/api/assets/token/icon.svg");
      registry.set(result, AsyncResult.failure(Cause.die("disconnected")));
      expect(
        registry.get(favicon({ ...target, environmentId: EnvironmentId.make("other") })),
      ).toBeNull();
      expect(registry.get(favicon({ ...target, cwd: "/other" }))).toBeNull();
      expect(registry.get(favicon({ ...target, faviconPath: "brand.svg" }))).toBeNull();
      expect(registry.get(favicon({ ...target, faviconPath: null }))).toBe(
        "https://remote.test/api/assets/token/icon.svg",
      );
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

/**
 * Environments whose `assets.createUrl` never answers until the test releases a call.
 * `started` receives the environment of each call as it begins, and `inFlight` counts
 * calls that have begun and not yet been released or interrupted.
 */
const makeAssetUrlHarness = Effect.fn("TestAssetUrl.makeHarness")(function* (
  environmentIds: ReadonlyArray<EnvironmentId>,
) {
  const started = yield* Queue.unbounded<EnvironmentId>();
  const inFlight = new Map<EnvironmentId, number>();
  const maxInFlight = new Map<EnvironmentId, number>();
  const releases = new Map<EnvironmentId, Queue.Queue<void>>();
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  const sessions = new Map<
    EnvironmentId,
    SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>
  >();
  const makeSession = (environmentId: EnvironmentId) =>
    ({
      initialConfig: Effect.succeed({ environment: { capabilities: {} } } as ServerConfig),
      client: {
        [WS_METHODS.assetsCreateUrl]: () =>
          Effect.gen(function* () {
            const now = (inFlight.get(environmentId) ?? 0) + 1;
            inFlight.set(environmentId, now);
            maxInFlight.set(environmentId, Math.max(maxInFlight.get(environmentId) ?? 0, now));
            yield* Queue.offer(started, environmentId);
            yield* Queue.take(releases.get(environmentId)!);
            return { relativeUrl: "/api/assets/token/image.png", expiresAt: 4_000_000_000_000 };
          }).pipe(
            Effect.ensuring(
              Effect.sync(() =>
                inFlight.set(environmentId, (inFlight.get(environmentId) ?? 1) - 1),
              ),
            ),
          ),
      },
    }) as unknown as RpcSession.RpcSession;
  for (const environmentId of environmentIds) {
    releases.set(environmentId, yield* Queue.unbounded<void>());
    const session = yield* SubscriptionRef.make(Option.some(makeSession(environmentId)));
    sessions.set(environmentId, session);
    supervisors.set(
      environmentId,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: "https://assets.example.test",
          wsBaseUrl: "wss://assets.example.test",
        }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session,
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
    );
  }
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (environmentId, effect) =>
    Effect.provideService(
      effect,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    environmentId,
    stream,
  ) =>
    Stream.provideService(
      stream,
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisors.get(environmentId)!,
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const atoms = createAssetEnvironmentAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
  );
  return {
    started,
    inFlight: (environmentId: EnvironmentId) => inFlight.get(environmentId) ?? 0,
    maxInFlight: (environmentId: EnvironmentId) => maxInFlight.get(environmentId) ?? 0,
    release: (environmentId: EnvironmentId) => Queue.offer(releases.get(environmentId)!, undefined),
    replaceSession: (environmentId: EnvironmentId) =>
      SubscriptionRef.set(sessions.get(environmentId)!, Option.some(makeSession(environmentId))),
    mountImages: (environmentId: EnvironmentId, count: number) => {
      for (let index = 0; index < count; index += 1) {
        registry.mount(
          atoms.createUrl({
            environmentId,
            input: { resource: { _tag: "attachment", attachmentId: `image-${index}` } },
          }),
        );
      }
    },
  };
});

describe("asset URL requests", () => {
  const remote = EnvironmentId.make("asset-remote");

  it.effect("keeps a thread of images from flooding one environment with requests", () =>
    Effect.gen(function* () {
      const harness = yield* makeAssetUrlHarness([remote]);
      const total = ASSET_URL_MAX_IN_FLIGHT * 3;
      harness.mountImages(remote, total);

      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.inFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);

      // Each answer admits the next waiting request.
      for (let call = 0; call < total; call += 1) {
        yield* harness.release(remote);
        if (call < total - ASSET_URL_MAX_IN_FLIGHT) yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
    }),
  );

  it.effect("frees the limit when the session behind the requests is replaced", () =>
    Effect.gen(function* () {
      const harness = yield* makeAssetUrlHarness([remote]);
      harness.mountImages(remote, ASSET_URL_MAX_IN_FLIGHT * 2);
      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }

      yield* harness.replaceSession(remote);
      for (let call = 0; call < ASSET_URL_MAX_IN_FLIGHT; call += 1) {
        yield* Queue.take(harness.started);
      }
      expect(harness.maxInFlight(remote)).toBe(ASSET_URL_MAX_IN_FLIGHT);
    }),
  );
});

describe("desktop-local media fallback", () => {
  const remote = EnvironmentId.make("media-remote");
  const local = EnvironmentId.make("media-local");
  const threadId = ThreadId.make("remote-thread");

  // The remote is missing every file; the desktop has one at every absolute path.
  const makeFallback = Effect.fn("TestAssetUrl.makeFallback")(function* () {
    const calls: Array<EnvironmentId> = [];
    const supervisor = (environmentId: EnvironmentId) =>
      Effect.gen(function* () {
        const session = {
          client: {
            [WS_METHODS.assetsCreateUrl]: ({ resource }: { resource: AssetResource }) =>
              Effect.suspend(() => {
                calls.push(environmentId);
                return environmentId === remote
                  ? Effect.fail(new AssetWorkspaceAssetNotFoundError({ resource }))
                  : Effect.succeed({ relativeUrl: "/api/assets/t/local.png", expiresAt: 4e12 });
              }),
          },
        } as unknown as RpcSession.RpcSession;
        return EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId,
            label: environmentId,
            httpBaseUrl: `https://${environmentId}.test`,
            wsBaseUrl: `wss://${environmentId}.test`,
          }),
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      });
    const supervisors = new Map([
      [remote, yield* supervisor(remote)],
      [local, yield* supervisor(local)],
    ]);
    type Registry = EnvironmentRegistry.EnvironmentRegistry["Service"];
    const run: Registry["run"] = (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      );
    const followStream: Registry["followStream"] = (environmentId, stream) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      );
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      run,
      followStream,
    } as unknown as Registry);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const atoms = createAssetEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
      Atom.make({ environmentId: local, httpBaseUrl: "https://media-local.test" }),
    );
    const load = (source: string) => {
      const media = resolveMediaSource(source, { threadId, workspaceRoot: "/tmp/repo" });
      if (media?.access !== "environment") throw new Error(`${source} is not host media`);
      calls.length = 0;
      return AtomRegistry.getResult(
        registry,
        atoms.createUrl({ environmentId: remote, input: { resource: media.resource } }),
      ).pipe(
        Effect.result,
        Effect.map((result) => ({ loaded: result._tag === "Success", calls: [...calls] })),
      );
    };
    return { load };
  });

  it.effect("keeps a relative Markdown image on the thread's environment", () =>
    Effect.gen(function* () {
      const { load } = yield* makeFallback();
      expect(yield* load("docs/report.png")).toEqual({ loaded: false, calls: [remote] });
      // The same resolved path written absolute still falls back, and shares no cached result.
      expect(yield* load("/tmp/repo/docs/report.png")).toEqual({
        loaded: true,
        calls: [remote, local],
      });
    }),
  );
});

const revisionedEnvironmentId = EnvironmentId.make("environment-1");
const revisionedResource: AssetResource = {
  _tag: "workspace-file",
  threadId: ThreadId.make("thread-1"),
  path: "docs/diagram.png",
};

type MintResult = AsyncResult.AsyncResult<{
  relativeUrl: string;
  expiresAt: number;
  fileRevision?: string;
}>;

const minted = (n: number, fileRevision?: string): MintResult =>
  AsyncResult.success({
    relativeUrl: `/a/${n}`,
    expiresAt: 60 * 60_000,
    ...(fileRevision === undefined ? {} : { fileRevision }),
  });

// A stand-in for the asset URL query: a refresh starts a mint (counted, shown as
// waiting) and `settle` completes the latest one.
function setup(initial: MintResult) {
  let mints = 0;
  // Node removal runs on the registry's scheduler; `unmount` flushes it so the
  // next mount of the same revision builds a fresh node.
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const server = Atom.make(initial).pipe(Atom.keepAlive);
  const query = Atom.readable(
    (get) => get(server),
    () => {
      mints += 1;
      registry.set(server, AsyncResult.waiting(registry.get(server)));
    },
  ).pipe(Atom.keepAlive);
  const revisioned = makeRevisionedAssetUrlFamily(
    () => query,
    () => 0,
  );
  const atom = (revision: string | null) =>
    revisioned({
      environmentId: revisionedEnvironmentId,
      input: { resource: revisionedResource },
      revision,
    });
  const mount = (revision: string | null) => {
    const release = registry.mount(atom(revision));
    return () => {
      release();
      for (const task of scheduled.splice(0)) task();
    };
  };
  const settle = (fileRevision?: string) => registry.set(server, minted(mints + 1, fileRevision));
  const url = (revision: string | null) => {
    const result = registry.get(atom(revision));
    return result._tag === "Success" ? result.value.relativeUrl : null;
  };
  return { mount, settle, url, mints: () => mints };
}

describe("makeRevisionedAssetUrlFamily", () => {
  it("re-mints a settled URL on first read and on each new revision, not on remount", () => {
    const { mount, settle, mints } = setup(minted(0));

    mount("mutation-1")();
    expect(mints()).toBe(1);
    settle();

    mount("mutation-1")();
    expect(mints()).toBe(1);

    mount("mutation-2")();
    expect(mints()).toBe(2);
  });

  it("keeps the URL while the file is unchanged and swaps it once the file changes", () => {
    const { mount, settle, url } = setup(minted(0, "file-a"));

    const first = mount("mutation-1");
    settle("file-a");
    first();

    const unchanged = mount("mutation-2");
    settle("file-a");
    expect(url("mutation-2")).toBe("/a/0");
    unchanged();

    // The query now holds /a/3; a later revision must still keep the URL on screen.
    const stillUnchanged = mount("mutation-3");
    expect(url("mutation-3")).toBe("/a/0");
    settle("file-a");
    expect(url("mutation-3")).toBe("/a/0");
    stillUnchanged();

    const edited = mount("mutation-4");
    settle("file-b");
    expect(url("mutation-4")).toBe("/a/5");
    edited();
  });

  it("hands a path the contract would reject to the server instead of throwing", () => {
    const resource: AssetResource = { ...revisionedResource, path: `/${"d/".repeat(2100)}x.png` };
    const requested: Array<AssetResource> = [];
    const revisioned = makeRevisionedAssetUrlFamily(({ input }) => {
      requested.push(input.resource);
      return Atom.make(AsyncResult.failure<AssetCreateUrlResult, string>(Cause.fail("too long")));
    });
    const result = AtomRegistry.make().get(
      revisioned({ environmentId: revisionedEnvironmentId, input: { resource }, revision: null }),
    );

    expect(requested).toEqual([resource]);
    expect(result._tag).toBe("Failure");
  });
});

describe("retainShownAssetUrl", () => {
  const state = { _tag: "Success", url: "https://host.example/image.png", expiresAt: 1 } as const;
  const shown = { key: "image", state };

  // regression: #54948 a dropped connection clears the route and fails the query
  it("keeps the shown URL while the connection is down or the URL is minted again", () => {
    expect(retainShownAssetUrl(null, "image", state, false)).toEqual(shown);
    expect(retainShownAssetUrl(shown, "image", { ...state }, false)).toBe(shown);
    for (const phase of ["offline", "reconnecting", "connecting", "available", "error"] as const) {
      // The route is cleared before the query settles, then the query fails.
      for (const lost of [{ _tag: "Loading" }, { _tag: "Failure" }] as const) {
        expect(
          retainShownAssetUrl(shown, "image", lost, isAssetUrlRefused(lost, phase, false)),
        ).toBe(shown);
      }
    }
    // Connected again, with the failed query running once more.
    expect(
      retainShownAssetUrl(
        shown,
        "image",
        { _tag: "Failure" },
        isAssetUrlRefused({ _tag: "Failure" }, "connected", true),
      ),
    ).toBe(shown);
  });

  it("drops the shown URL when the host refuses it or the image changes", () => {
    const failure = { _tag: "Failure" } as const;
    expect(
      retainShownAssetUrl(shown, "image", failure, isAssetUrlRefused(failure, "connected", false)),
    ).toBeNull();
    const denied = { _tag: "Failure", reason: "missing-file-access" } as const;
    expect(
      retainShownAssetUrl(shown, "image", denied, isAssetUrlRefused(denied, "offline", false)),
    ).toBeNull();
    expect(retainShownAssetUrl(shown, "other", { _tag: "Loading" }, false)).toBeNull();
  });
});
