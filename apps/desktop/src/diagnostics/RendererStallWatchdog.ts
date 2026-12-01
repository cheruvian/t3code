import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import { RENDERER_HEARTBEAT_CHANNEL } from "../ipc/channels.ts";

const HEARTBEAT_INTERVAL_MS = 1_000;
export const CHECK_INTERVAL_MS = 1_000;
export const STALL_THRESHOLD_MS = 6_000;
export const CAPTURE_DURATION_MS = 5_000;
export const MIN_CAPTURE_INTERVAL_MS = 300_000;
export const MAX_RETAINED_PROFILES = 5;

type HeapSample = { sampledAt: number; usedBytes: number };

const METADATA_KEYS = [
  "heapHistory",
  "capturedAt",
  "stallDurationMs",
  "heartbeatIntervalMs",
  "missedHeartbeatCount",
  "captureDurationMs",
  "appVersion",
  "platform",
  "arch",
  "processUptimeSeconds",
  "sessionCaptureIndex",
] as const;

type HeartbeatEvent = { readonly sender: { readonly id: number } };
type HeartbeatListener = (event: HeartbeatEvent, heap?: unknown) => void;

export interface RendererStallTarget {
  readonly id: number;
  readonly isActive: () => boolean;
  readonly debugger: {
    readonly attach: (protocolVersion: string) => void;
    readonly isAttached: () => boolean;
    readonly detach: () => void;
    readonly sendCommand: (method: string) => Promise<unknown>;
  };
}

export interface RendererStallWatchdogDependencies {
  readonly ipcMain: {
    readonly on: (channel: string, listener: HeartbeatListener) => void;
    readonly removeListener: (channel: string, listener: HeartbeatListener) => void;
  };
  readonly fileSystem: {
    readonly makeDirectory: (path: string) => Effect.Effect<void>;
    readonly writeFileString: (path: string, contents: string) => Effect.Effect<void>;
    readonly readDirectory: (path: string) => Effect.Effect<ReadonlyArray<string>>;
    readonly remove: (path: string) => Effect.Effect<void>;
  };
  readonly diagnosticsDir: string;
  readonly appVersion: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly processUptime: () => number;
  readonly onPowerEvent: (
    eventName: "lock-screen" | "unlock-screen" | "suspend" | "resume",
    listener: () => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

function evaluateStall(input: {
  readonly active: boolean;
  readonly lastHeartbeatAt: number;
  readonly now: number;
  readonly stallThresholdMs: number;
}): boolean {
  return input.active && input.now - input.lastHeartbeatAt >= input.stallThresholdMs;
}

function evaluateCaptureAllowed(input: {
  readonly now: number;
  readonly lastCaptureAt: number | undefined;
  readonly minIntervalMs: number;
  readonly captureInProgress: boolean;
}): boolean {
  return (
    !input.captureInProgress &&
    (input.lastCaptureAt === undefined || input.now - input.lastCaptureAt >= input.minIntervalMs)
  );
}

export class RendererStallWatchdog extends Context.Service<
  RendererStallWatchdog,
  {
    readonly watch: (target: RendererStallTarget) => Effect.Effect<never>;
    readonly captureNow: (target: RendererStallTarget) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/diagnostics/RendererStallWatchdog") {}

export function installRendererStallWatchdog(input: {
  readonly enabled: boolean;
  readonly watchdog: RendererStallWatchdog["Service"];
  readonly target: RendererStallTarget;
  readonly runFork: (effect: Effect.Effect<never>) => Fiber.Fiber<never>;
}): Fiber.Fiber<never> | undefined {
  return input.enabled ? input.runFork(input.watchdog.watch(input.target)) : undefined;
}

const { logInfo, logWarning } = makeComponentLogger("renderer-stall-watchdog");

const RendererStallMetadata = Schema.Struct({
  heapHistory: Schema.Array(Schema.Struct({ sampledAt: Schema.Number, usedBytes: Schema.Number })),
  capturedAt: Schema.String,
  stallDurationMs: Schema.Number,
  heartbeatIntervalMs: Schema.Number,
  missedHeartbeatCount: Schema.Number,
  captureDurationMs: Schema.Number,
  appVersion: Schema.String,
  platform: Schema.String,
  arch: Schema.String,
  processUptimeSeconds: Schema.Number,
  sessionCaptureIndex: Schema.Number,
});
const encodeMetadata = Schema.encodeSync(Schema.fromJsonString(RendererStallMetadata));
const encodeProfile = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const attempt = <A>(evaluate: () => A): Effect.Effect<A> => Effect.sync(evaluate);

const attemptPromise = <A>(evaluate: () => Promise<A>): Effect.Effect<A> =>
  Effect.promise(evaluate);

export function makeRendererStallWatchdog(
  dependencies: RendererStallWatchdogDependencies,
): RendererStallWatchdog["Service"] {
  let lastCaptureAt: number | undefined;
  let capturesThisSession = 0;
  let captureInProgress = false;
  const pruneProfiles = Effect.fn("rendererStallWatchdog.pruneProfiles")(function* () {
    const entries = yield* dependencies.fileSystem.readDirectory(dependencies.diagnosticsDir);
    const captureBasenames = [
      ...new Set(
        entries.flatMap((entry) => {
          const match =
            /^(renderer-stall-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)\.(?:cpuprofile|json)$/.exec(
              entry,
            );
          const basename = match?.[1];
          return basename ? [basename] : [];
        }),
      ),
    ]
      .sort()
      .toReversed();
    for (const basename of captureBasenames.slice(MAX_RETAINED_PROFILES)) {
      yield* dependencies.fileSystem.remove(
        `${dependencies.diagnosticsDir}/${basename}.cpuprofile`,
      );
      yield* dependencies.fileSystem.remove(`${dependencies.diagnosticsDir}/${basename}.json`);
    }
  });
  const capture = Effect.fn("rendererStallWatchdog.capture")(function* (
    target: RendererStallTarget,
    input: {
      readonly capturedAt: number;
      readonly stallDurationMs: number;
      readonly heapHistory: readonly HeapSample[];
      readonly sessionCaptureIndex: number;
    },
  ) {
    const capturedAt = DateTime.formatIso(DateTime.makeUnsafe(input.capturedAt));
    const basename = `renderer-stall-${capturedAt.replaceAll(":", "-")}`;
    const profilePath = `${dependencies.diagnosticsDir}/${basename}.cpuprofile`;
    const metadataPath = `${dependencies.diagnosticsDir}/${basename}.json`;

    yield* attempt(() => target.debugger.attach("1.3"));
    yield* attemptPromise(() => target.debugger.sendCommand("Profiler.enable"));
    yield* attemptPromise(() => target.debugger.sendCommand("Profiler.start"));
    yield* Effect.sleep(CAPTURE_DURATION_MS);
    const result = yield* attemptPromise(() => target.debugger.sendCommand("Profiler.stop"));
    yield* attemptPromise(() => target.debugger.sendCommand("Profiler.disable"));
    const profile =
      typeof result === "object" && result !== null && "profile" in result
        ? result.profile
        : result;
    const metadata = {
      capturedAt,
      stallDurationMs: input.stallDurationMs,
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      missedHeartbeatCount: Math.floor(input.stallDurationMs / HEARTBEAT_INTERVAL_MS),
      captureDurationMs: CAPTURE_DURATION_MS,
      appVersion: dependencies.appVersion,
      platform: dependencies.platform,
      arch: dependencies.arch,
      processUptimeSeconds: Math.floor(dependencies.processUptime()),
      heapHistory: input.heapHistory,
      sessionCaptureIndex: input.sessionCaptureIndex,
    } satisfies Record<(typeof METADATA_KEYS)[number], string | number | readonly HeapSample[]>;

    yield* dependencies.fileSystem.makeDirectory(dependencies.diagnosticsDir);
    yield* dependencies.fileSystem.writeFileString(profilePath, encodeProfile(profile));
    yield* dependencies.fileSystem.writeFileString(metadataPath, `${encodeMetadata(metadata)}\n`);
    yield* pruneProfiles().pipe(
      Effect.catchCause((cause) =>
        logWarning("renderer stall profile retention failed", { cause }),
      ),
    );
    yield* logInfo("renderer stall CPU profile captured", {
      profilePath,
      metadataPath,
      stallDurationMs: input.stallDurationMs,
      sessionCaptureIndex: input.sessionCaptureIndex,
    });
  });

  const captureNow = Effect.fn("rendererStallWatchdog.captureNow")(function* (
    target: RendererStallTarget,
    stallDurationMs = 0,
    heapHistory: readonly HeapSample[] = [],
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (
      !evaluateCaptureAllowed({
        now,
        lastCaptureAt,
        minIntervalMs: MIN_CAPTURE_INTERVAL_MS,
        captureInProgress,
      })
    ) {
      return false;
    }
    lastCaptureAt = now;
    capturesThisSession += 1;
    captureInProgress = true;
    return yield* capture(target, {
      heapHistory: [...heapHistory],
      capturedAt: now,
      stallDurationMs,
      sessionCaptureIndex: capturesThisSession,
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (target.debugger.isAttached()) target.debugger.detach();
          captureInProgress = false;
        }),
      ),
      Effect.as(true),
    );
  });

  const watch = Effect.fn("rendererStallWatchdog.watch")(function* (
    target: RendererStallTarget,
  ): Effect.fn.Return<never> {
    let heartbeatPending = false;
    let lastHeartbeatAt = yield* Clock.currentTimeMillis;
    const unavailablePowerStates = new Set<"locked" | "suspended">();
    const heapHistory: HeapSample[] = [];
    let pendingHeap: number | undefined;
    const listener: HeartbeatListener = (event, heap) => {
      if (event.sender.id !== target.id) return;
      heartbeatPending = true;
      if (typeof heap === "number" && Number.isSafeInteger(heap) && heap > 0) pendingHeap = heap;
    };

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const updatePowerState = (state: "locked" | "suspended", unavailable: boolean): void => {
          if (unavailable) unavailablePowerStates.add(state);
          else unavailablePowerStates.delete(state);
          heartbeatPending = true;
        };
        yield* Effect.all(
          [
            dependencies.onPowerEvent("lock-screen", () => updatePowerState("locked", true)),
            dependencies.onPowerEvent("unlock-screen", () => updatePowerState("locked", false)),
            dependencies.onPowerEvent("suspend", () => updatePowerState("suspended", true)),
            dependencies.onPowerEvent("resume", () => updatePowerState("suspended", false)),
          ],
          { concurrency: "unbounded" },
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => dependencies.ipcMain.on(RENDERER_HEARTBEAT_CHANNEL, listener)),
          () =>
            Effect.sync(() =>
              dependencies.ipcMain.removeListener(RENDERER_HEARTBEAT_CHANNEL, listener),
            ),
        );
        return yield* Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep(CHECK_INTERVAL_MS);
            const now = yield* Clock.currentTimeMillis;
            if (pendingHeap !== undefined) {
              heapHistory.push({ sampledAt: now, usedBytes: pendingHeap });
              if (heapHistory.length > 30) heapHistory.shift();
              pendingHeap = undefined;
            }
            const active = target.isActive();
            if (!active || unavailablePowerStates.size > 0) {
              heartbeatPending = false;
              lastHeartbeatAt = now;
              return;
            }
            if (heartbeatPending) {
              heartbeatPending = false;
              lastHeartbeatAt = now;
              return;
            }
            if (
              !evaluateStall({
                active,
                lastHeartbeatAt,
                now,
                stallThresholdMs: STALL_THRESHOLD_MS,
              })
            ) {
              return;
            }

            yield* captureNow(target, now - lastHeartbeatAt, heapHistory).pipe(
              Effect.catchCause((cause) =>
                logWarning("renderer stall CPU profile capture failed", {
                  cause,
                  stallDurationMs: now - lastHeartbeatAt,
                  sessionCaptureIndex: capturesThisSession,
                }),
              ),
            );
          }),
        );
      }),
    );
  });

  return RendererStallWatchdog.of({ watch, captureNow });
}

export const layer = (ipcMain: typeof Electron.ipcMain) =>
  Layer.effect(
    RendererStallWatchdog,
    Effect.gen(function* () {
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
      const fileSystem = yield* FileSystem.FileSystem;
      return makeRendererStallWatchdog({
        ipcMain,
        fileSystem: {
          makeDirectory: (path) =>
            fileSystem.makeDirectory(path, { recursive: true }).pipe(Effect.orDie),
          writeFileString: (path, contents) =>
            fileSystem.writeFileString(path, contents).pipe(Effect.orDie),
          readDirectory: (path) => fileSystem.readDirectory(path).pipe(Effect.orDie),
          remove: (path) => fileSystem.remove(path, { force: true }).pipe(Effect.orDie),
        },
        diagnosticsDir: environment.path.join(
          environment.stateDir,
          "diagnostics",
          "renderer-stalls",
        ),
        appVersion: environment.appVersion,
        platform: environment.platform,
        arch: environment.processArch,
        processUptime: () => process.uptime(),
        onPowerEvent: powerMonitor.onSimpleEvent,
      });
    }),
  );
