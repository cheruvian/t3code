import {
  Arguments as HostProcessArguments,
  IsExecutable as HostProcessIsExecutable,
} from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Option from "effect/Option";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { loadCaller, unavailable } from "../mcp/threadAccess.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { T3CredentialBroker } from "@t3tools/credential-broker";
import {
  CredentialBrokerError,
  CredentialBrokerFailureCode,
  OrchestratorMcpFailure,
  type CredentialBrokerAction,
  type CredentialBrokerState,
  type CredentialCaller,
  type CredentialExecInput,
  type CredentialSignInInput,
  type CredentialExecution,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";

export class CredentialBroker extends Context.Service<
  CredentialBroker,
  {
    readonly execute: (
      caller: CredentialCaller,
      input: CredentialExecInput,
    ) => Effect.Effect<CredentialExecution, CredentialBrokerError>;
    readonly executeFromTool: (
      input: CredentialExecInput,
    ) => Effect.Effect<
      CredentialExecution,
      OrchestratorMcpFailure,
      | McpInvocationContext.McpInvocationContext
      | ProjectService.ProjectService
      | ThreadManagement.ThreadManagementService
      | SecureRandom.SecureRandom
    >;
    readonly signInFromTool: (
      input: CredentialSignInInput,
    ) => Effect.Effect<
      CredentialExecution,
      OrchestratorMcpFailure,
      | McpInvocationContext.McpInvocationContext
      | ProjectService.ProjectService
      | ThreadManagement.ThreadManagementService
      | SecureRandom.SecureRandom
    >;
    readonly action: (
      sessionId: string,
      input: CredentialBrokerAction,
    ) => Effect.Effect<void, CredentialBrokerError>;
    readonly subscribe: (
      sessionId: string,
      viewId: string,
    ) => Stream.Stream<CredentialBrokerState, CredentialBrokerError>;
  }
>()("t3/secrets/CredentialBroker") {}

/** Only stable broker codes cross the boundary; never copy provider error text. */
const isBrokerFailureCode = Schema.is(CredentialBrokerFailureCode);
export function safeBrokerFailure(error: unknown) {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return new CredentialBrokerError({
    code: isBrokerFailureCode(code) ? code : "broker_unavailable",
  });
}
const isVaultFailure = Schema.is(
  Schema.Struct({
    stage: Schema.Literals([
      "get_item",
      "sync",
      "list_items",
      "parse_json",
      "validate_response",
      "process_items",
    ]),
    threadId: Schema.optional(Schema.String),
    listing: Schema.optional(
      Schema.Struct({
        bytes: Schema.Int,
        stderrBytes: Schema.Int,
        envelope: Schema.Literals(["none", "prefix", "suffix", "both", "invalid_array"]),
        capture: Schema.optional(Schema.Literals(["saved", "exists", "failed"])),
        shape: Schema.Literals([
          "empty",
          "unexpected_prefix",
          "array_delimited",
          "missing_array_end",
        ]),
        offset: Schema.optional(Schema.Int),
      }),
    ),
    category: Schema.Literals([
      "retrieval_failed",
      "vault_locked",
      "empty_field",
      "identity_only",
      "host_mismatch",
      "cli_failed",
      "cli_unavailable",
      "cli_timeout",
      "output_limit",
      "profile_invalid",
      "login_expired",
      "invalid_json",
      "invalid_response",
      "refresh_invalidated",
      "invalid_item",
    ]),
  }),
);

export const traceVaultFailure = (failure: unknown) => {
  if (!isVaultFailure(failure)) return Effect.void;
  const retrieval = failure.stage === "get_item";
  return Effect.void.pipe(
    Effect.withSpan("CredentialBroker.vaultFailure", {
      attributes: {
        "credential.stage": failure.stage,
        "credential.failure_category": failure.category,
        ...(failure.stage === "parse_json" && failure.listing
          ? {
              "credential.list_bytes": failure.listing.bytes,
              "credential.list_stderr_bytes": failure.listing.stderrBytes,
              "credential.list_envelope": failure.listing.envelope,
              ...(failure.listing.capture
                ? { "credential.encrypted_capture": failure.listing.capture }
                : {}),
              "credential.list_shape": failure.listing.shape,
              ...(failure.listing.offset !== undefined
                ? { "credential.parse_offset_utf16": failure.listing.offset }
                : {}),
            }
          : {}),
        ...(retrieval && failure.threadId
          ? { "orchestration_v2.thread_id": failure.threadId }
          : {}),
      },
    }),
  );
};

export const runBrokerAction = Effect.fn("CredentialBroker.action")(function* (
  broker: Pick<T3CredentialBroker, "action">,
  sessionId: string,
  input: CredentialBrokerAction,
) {
  yield* Effect.annotateCurrentSpan("credential.action", input.type);
  yield* Effect.tryPromise({
    try: () => broker.action(sessionId, input),
    catch: (error) => {
      const failure =
        typeof error === "object" && error !== null && "refreshFailure" in error
          ? error.refreshFailure
          : undefined;
      return isVaultFailure(failure) && failure.stage !== "get_item"
        ? { stage: failure.stage, category: failure.category }
        : undefined;
    },
  }).pipe(
    Effect.tapError((failure) =>
      input.type === "refresh"
        ? Effect.annotateCurrentSpan({
            "credential.failure_code": "broker_unavailable",
            ...(failure
              ? {
                  "credential.refresh_stage": failure.stage,
                  "credential.refresh_failure_category": failure.category,
                }
              : {}),
          })
        : Effect.void,
    ),
    Effect.mapError(() => new CredentialBrokerError({})),
  );
});

const toolBrokerFailure = (error: CredentialBrokerError) =>
  new OrchestratorMcpFailure({ code: "credential_broker_error", message: error.message });

/** Bind one authenticated tool invocation to its thread and committed lifetime. */
export const bindToolCall = Effect.fn("bindToolCall")(function* <
  Input extends CredentialExecInput | CredentialSignInInput,
>(
  input: Input,
  execute: (
    caller: CredentialCaller,
    input: Input,
  ) => Effect.Effect<CredentialExecution, CredentialBrokerError>,
) {
  const context = yield* loadCaller();
  const { thread } = yield* McpInvocationContext.requireThreadScope(
    context.scope,
    "Credential Broker",
  );
  const caller = context.caller;
  if (!caller || !caller.activeRunId) return yield* unavailable();
  yield* Effect.annotateCurrentSpan({
    "orchestration_v2.thread_id": thread.threadId,
    "credential.browser_requested": input.browserTabId !== undefined,
    "credential.field": "field" in input ? input.field : "login",
  });
  const projects = yield* ProjectService.ProjectService;
  const project = yield* projects.getShell(caller.projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* unavailable();
  const crypto = yield* SecureRandom.SecureRandom;

  // The UUID names this exact handler invocation and its cancellable fiber.
  // Thread/session/run/workspace come from authenticated server state, never shell labels.
  const toolCallId = yield* crypto.uuidV4().pipe(Effect.orDie);
  const sequence = yield* context.threads
    .getThreadEventSequence(thread.threadId)
    .pipe(Effect.mapError(unavailable));
  const current = yield* context.threads
    .getThreadShell(thread.threadId)
    .pipe(Effect.mapError(unavailable));
  if (
    !current ||
    current.activeRunId !== caller.activeRunId ||
    current.providerInstanceId !== thread.providerInstanceId
  )
    return yield* unavailable();
  const stopped = context.threads
    .streamStoredEventsFrom({ threadId: thread.threadId, afterSequence: sequence })
    .pipe(
      Stream.filter(
        ({ event }) =>
          (event.type === "run.updated" &&
            event.payload.id === caller.activeRunId &&
            ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(
              event.payload.status,
            )) ||
          ["thread.archived", "thread.deleted", "thread.provider-switched"].includes(event.type),
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.mapError(unavailable),
      Effect.andThen(
        Effect.fail(toolBrokerFailure(new CredentialBrokerError({ code: "caller_cancelled" }))),
      ),
    );
  return yield* execute(
    {
      environmentId: context.scope.environmentId,
      ...thread,
      threadTitle: caller.title,
      projectId: caller.projectId,
      projectName: project.value.title,
      runId: caller.activeRunId,
      toolCallId,
      workspace: caller.worktreePath ?? project.value.workspaceRoot,
      agent: caller.modelSelection.model,
    },
    input,
  ).pipe(Effect.mapError(toolBrokerFailure), Effect.raceFirst(stopped));
});

export const credentialBrowserAgentSessionId = (
  caller: Pick<CredentialCaller, "environmentId" | "providerSessionId" | "threadId">,
) => `${caller.environmentId}\u0000${caller.providerSessionId}\u0000${caller.threadId}`;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const browser = yield* ServerBrowser.ServerBrowser;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const argv = yield* HostProcessArguments;
  const executable = yield* HostProcessIsExecutable;
  const workerEntrypoint = executable
    ? ["__credential-broker-worker"]
    : [argv[1]!, "__credential-broker-worker"];
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  // This adapter owns the Promise boundary to the credential broker.
  const broker = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new T3CredentialBroker({
          runtime: path.join(config.stateDir, "credential-broker"),
          workerEntrypoint,
          onVaultFailure: (failure) => runSync(traceVaultFailure(failure)),
        }),
    ),
    (broker) => Effect.promise(() => broker.close()).pipe(Effect.ignore),
  );
  if (registry.onRevoke) {
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        registry.onRevoke!((id) =>
          Effect.promise(() => broker.cancelSession(id)).pipe(Effect.ignore),
        ),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
  }
  const execute = Effect.fn("CredentialBroker.execute")(
    (caller: CredentialCaller, input: CredentialExecInput) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({
            "orchestration_v2.thread_id": caller.threadId,
            "credential.browser_requested": input.browserTabId !== undefined,
            "credential.field": input.field,
            "credential.stage": "browser_bridge",
          });
          const bridge =
            input.browserTabId === undefined
              ? undefined
              : yield* browser.scriptBridge({
                  threadId: caller.threadId,
                  tabId: input.browserTabId,
                  site: input.site,
                  agentSessionId: credentialBrowserAgentSessionId(caller),
                });
          yield* Effect.annotateCurrentSpan("credential.stage", "broker_execution");
          return yield* Effect.tryPromise({
            try: (signal) =>
              broker.execute(
                caller,
                input,
                signal,
                bridge ? { T3_BROWSER_URL: bridge.endpoint } : undefined,
              ),
            catch: safeBrokerFailure,
          }).pipe(
            Effect.tapError((error) =>
              Effect.annotateCurrentSpan(
                "credential.failure_code",
                error.code ?? "broker_unavailable",
              ),
            ),
            Effect.tap((result) =>
              Effect.annotateCurrentSpan({
                "credential.state": result.state,
                ...(result.failureStage ? { "credential.failure_stage": result.failureStage } : {}),
                "credential.exit_code": result.exitCode ?? -1,
                "credential.failure_code": result.failureCode ?? "none",
              }),
            ),
            Effect.ensuring(
              Effect.promise(() => broker.cancelCall(caller.toolCallId)).pipe(Effect.ignore),
            ),
          );
        }),
      ),
  );
  const signIn = Effect.fn("CredentialBroker.signIn")(
    (caller: CredentialCaller, input: CredentialSignInInput) =>
      Effect.scoped(
        Effect.gen(function* () {
          const submit = yield* browser.browserSignIn({
            threadId: caller.threadId,
            tabId: input.browserTabId,
            site: input.site,
            agentSessionId: credentialBrowserAgentSessionId(caller),
          });
          return yield* Effect.tryPromise({
            try: (signal) => broker.signIn(caller, input, signal, submit),
            catch: safeBrokerFailure,
          }).pipe(
            Effect.ensuring(
              Effect.promise(() => broker.cancelCall(caller.toolCallId)).pipe(Effect.ignore),
            ),
          );
        }),
      ),
  );
  return CredentialBroker.of({
    execute,
    signInFromTool: Effect.fn("CredentialBroker.signInFromTool")((input) =>
      McpInvocationContext.requireThreadMcpCapability("preview").pipe(
        Effect.mapError(unavailable),
        Effect.andThen(bindToolCall(input, signIn)),
      ),
    ),
    executeFromTool: Effect.fn("CredentialBroker.executeFromTool")((input) =>
      (input.browserTabId === undefined
        ? Effect.void
        : McpInvocationContext.requireThreadMcpCapability("preview").pipe(
            Effect.mapError(unavailable),
          )
      ).pipe(Effect.andThen(bindToolCall(input, execute))),
    ),
    action: (sessionId, input) => runBrokerAction(broker, sessionId, input),
    subscribe: (sessionId, viewId) =>
      Stream.callback<CredentialBrokerState, CredentialBrokerError>(
        (queue) =>
          Effect.acquireRelease(
            Effect.try({
              try: () =>
                broker.subscribe(sessionId, viewId, (state) => {
                  Queue.offerUnsafe(queue, state);
                }),
              catch: () => new CredentialBrokerError({}),
            }),
            (unsubscribe) => Effect.sync(unsubscribe),
          ),
        { bufferSize: 1, strategy: "sliding" },
      ),
  });
});
export const layer = Layer.effect(CredentialBroker, make);
