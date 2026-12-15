import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";

import type { ServerEventLoopStall } from "@t3tools/contracts";
import { RotatingFileSink, RotatingFileSinkError } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Duration from "effect/Duration";
import { DEFAULT_PERFORMANCE_SETTINGS } from "@t3tools/contracts";
import { runtimePerformanceSettings } from "../performanceSettings.ts";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as Metrics from "./Metrics.ts";

// The timer stays native; subtract its interval to report excess event-loop delay.
const RESOLUTION_MS = 20;
// Lag is measured against this timer, so a stall can be undercounted by up to LAG_TIMER_MS.
const LAG_TIMER_MS = 1000;
const STALL_THRESHOLD_MS = 2000;
// A stall line is about 250 bytes, so the file and its one backup keep the last
// 1000 to 2000 stalls.
const STALL_LOG_MAX_BYTES = 256 * 1024;
// Long enough that users felt it. Shorter stalls stay in the log only.
const NOTICEABLE_STALL_MS = 5000;
// Clients show what they get, so an old stall must not explain a new drop.
const NOTICEABLE_STALL_MAX_AGE_MS = 5 * 60_000;

export class EventLoopMonitor extends Context.Reference<{
  /**
   * The latest stall of 5 s or more, if seen in the last 5 minutes. It samples
   * first, so a stall that ended just before a client reconnected is included.
   */
  readonly latestNoticeableStall: Effect.Effect<ServerEventLoopStall | undefined>;
}>("t3/observability/EventLoopMonitor", {
  defaultValue: () => ({ latestNoticeableStall: Effect.undefined }),
}) {}

/** One sample interval as Node reports it. Delay in ns, active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxNs: number;
  readonly delayP95Ns: number;
  readonly delayP99Ns: number;
  readonly delayMeanNs: number;
  readonly timerDelayMaxMs?: number;
  readonly activeMs: number;
  readonly utilization: number;
  readonly usage: Pick<
    NodeJS.ResourceUsage,
    | "userCPUTime"
    | "systemCPUTime"
    | "majorPageFault"
    | "minorPageFault"
    | "involuntaryContextSwitches"
  >;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  /** Wall time the readings cover. */
  readonly elapsedMs: number;
  /** One-minute load average, undefined on Windows. */
  readonly loadAverage: number | undefined;
  readonly cpuCount: number;
}

/**
 * Largest lateness of a fixed timer, with the pending gap included at each take. Node's
 * `monitorEventLoopDelay` drops the first gap after every reset, so a stall spanning a sample,
 * including one a connecting client triggers, never showed in it.
 */
export const makeLagTracker = (timerMs: number, startedAt: number) => {
  let previousAt = startedAt;
  let maxLagMs = 0;
  const tick = (now: number) => {
    maxLagMs = Math.max(maxLagMs, now - previousAt - timerMs);
    previousAt = now;
  };
  return {
    tick,
    take: (now: number) => {
      tick(now);
      const lagMs = maxLagMs;
      maxLagMs = 0;
      return lagMs;
    },
  };
};

const makeNodeSampler = Effect.gen(function* () {
  const histogram = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: RESOLUTION_MS });
      histogram.enable();
      return histogram;
    }),
    (histogram) => Effect.sync(() => histogram.disable()),
  );
  const lag = makeLagTracker(LAG_TIMER_MS, NodePerfHooks.performance.now());
  yield* Effect.sync(() => lag.tick(NodePerfHooks.performance.now())).pipe(
    Effect.repeat(Schedule.spaced(`${LAG_TIMER_MS} millis`)),
    Effect.forkScoped,
  );
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let usage = process.resourceUsage();
  let sampledAt = NodePerfHooks.performance.now();

  return Effect.sync(() => {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const nextSampledAt = NodePerfHooks.performance.now();
    const memory = process.memoryUsage();
    const loop = NodePerfHooks.performance.eventLoopUtilization(nextElu, elu);
    const readings: EventLoopReadings = {
      delayMaxNs: histogram.max,
      delayP95Ns: histogram.percentile(95),
      delayP99Ns: histogram.percentile(99),
      delayMeanNs: histogram.mean,
      timerDelayMaxMs: Math.round(lag.take(nextSampledAt)),
      activeMs: loop.active,
      utilization: loop.utilization,
      usage: {
        userCPUTime: nextUsage.userCPUTime - usage.userCPUTime,
        systemCPUTime: nextUsage.systemCPUTime - usage.systemCPUTime,
        majorPageFault: nextUsage.majorPageFault - usage.majorPageFault,
        minorPageFault: nextUsage.minorPageFault - usage.minorPageFault,
        involuntaryContextSwitches:
          nextUsage.involuntaryContextSwitches - usage.involuntaryContextSwitches,
      },
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      elapsedMs: nextSampledAt - sampledAt,
      // Windows has no load average and reports 0, which a running process never sees elsewhere.
      loadAverage: NodeOS.loadavg()[0] || undefined,
      cpuCount: NodeOS.availableParallelism(),
    };
    histogram.reset();
    elu = nextElu;
    usage = nextUsage;
    sampledAt = nextSampledAt;
    return readings;
  });
});

/**
 * Returns the stall to report for one sample in ms, or undefined when there was none.
 */
export const stallMs = (readings: EventLoopReadings) => {
  const { activeMs } = readings;
  const delayMaxMs = maxDelayMs(readings);
  // libuv clocks run during macOS/Windows sleep; idle poll time distinguishes it from stalls.
  if (delayMaxMs <= STALL_THRESHOLD_MS || activeMs < delayMaxMs) return undefined;
  return delayMaxMs;
};

const excessDelayMs = (ns: number) =>
  Number.isFinite(ns) ? Math.max(0, Math.round((ns / 1e6 - RESOLUTION_MS) * 100) / 100) : 0;
const maxDelayMs = (readings: EventLoopReadings) =>
  Math.max(excessDelayMs(readings.delayMaxNs), readings.timerDelayMaxMs ?? 0);
// Untraced: it runs inside every 30-second tick, which already has the monitor's own span.
const recordGauges = Effect.fnUntraced(function* (readings: EventLoopReadings) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  yield* Metric.update(Metrics.serverResidentBytes, readings.rssBytes);
  yield* Metric.update(Metrics.serverHeapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(Metrics.serverEventLoopUtilization, readings.utilization);
  yield* Metric.update(Metrics.serverEventLoopDelayMax, maxDelayMs(readings));
  if (readings.elapsedMs > 0) {
    yield* Metric.update(Metrics.serverCpuUtilization, cpuMs / readings.elapsedMs);
  }
});

const encodeStallLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface StallLogOptions {
  readonly filePath: string;
  readonly maxBytes: number;
}

/**
 * Event-loop stalls reach local traces, Settings diagnostics, and a bounded NDJSON log.
 * Injectable sampling and size limits keep stall tests deterministic.
 */
export const layerWith = (
  makeSampler: Effect.Effect<Effect.Effect<EventLoopReadings>, never, Scope.Scope>,
  options?: StallLogOptions | Effect.Effect<number>,
  configuredInterval?: Effect.Effect<number>,
) => {
  const stallLog = options && "filePath" in options ? options : undefined;
  const reportInterval =
    options && !("filePath" in options)
      ? options
      : (configuredInterval ??
        Effect.succeed(DEFAULT_PERFORMANCE_SETTINGS.eventLoopReportIntervalMs));
  return Layer.effect(
    EventLoopMonitor,
    Effect.gen(function* () {
      const sample = yield* makeSampler;
      // Clients sample on connect as well as the timer, and the sampler resets shared state.
      const sampling = yield* Semaphore.make(1);
      const warmedUp = yield* Ref.make(false);
      const latestNoticeableStall = yield* Ref.make<
        { readonly stall: ServerEventLoopStall; readonly detectedAtMs: number } | undefined
      >(undefined);
      const stallSink =
        stallLog === undefined
          ? undefined
          : yield* Effect.try({
              try: () =>
                new RotatingFileSink({
                  filePath: stallLog.filePath,
                  maxBytes: stallLog.maxBytes,
                  maxFiles: 1,
                  throwOnError: true,
                }),
              catch: (cause) =>
                new RotatingFileSinkError({
                  operation: "initialize",
                  filePath: stallLog.filePath,
                  cause,
                }),
            }).pipe(
              Effect.catch(() =>
                Effect.logWarning("event loop stall log unavailable", {
                  filePath: stallLog.filePath,
                }).pipe(Effect.as(undefined)),
              ),
            );
      const tick = Effect.gen(function* () {
        const readings = yield* sample;
        yield* recordGauges(readings);
        const idleGapDetected = readings.activeMs < maxDelayMs(readings);
        yield* Effect.void.pipe(
          Effect.withSpan("server.eventLoop.health", {
            root: true,
            level: "Info",
            attributes: {
              delayMaxMs: idleGapDetected ? 0 : maxDelayMs(readings),
              delayP95Ms: idleGapDetected ? 0 : excessDelayMs(readings.delayP95Ns),
              delayP99Ms: idleGapDetected ? 0 : excessDelayMs(readings.delayP99Ns),
              delayMeanMs: idleGapDetected ? 0 : excessDelayMs(readings.delayMeanNs),
              idleGapDetected,
              utilization: Math.round(readings.utilization * 1000) / 1000,
            },
          }),
        );
        const delayMaxMs = stallMs(readings);
        if (delayMaxMs === undefined) return;
        const { utilization, usage, rssBytes, loadAverage, cpuCount } = readings;
        const now = yield* DateTime.now;
        const detectedAt = DateTime.formatIso(now);
        if (delayMaxMs >= NOTICEABLE_STALL_MS) {
          yield* Ref.set(latestNoticeableStall, {
            detectedAtMs: DateTime.toEpochMillis(now),
            stall: {
              detectedAt,
              durationMs: delayMaxMs,
              ...(loadAverage === undefined
                ? {}
                : { loadAverage: Math.round(loadAverage * 10) / 10 }),
              cpuCount,
            },
          });
        }
        const attributes = {
          delayMaxMs,
          utilization: Math.round(utilization * 100) / 100,
          cpuUserMs: Math.round(usage.userCPUTime / 1000),
          cpuSystemMs: Math.round(usage.systemCPUTime / 1000),
          majorPageFaults: usage.majorPageFault,
          minorPageFaults: usage.minorPageFault,
          involuntaryContextSwitches: usage.involuntaryContextSwitches,
          rssMb: Math.round(rssBytes / 1024 / 1024),
        };
        // Root, as the stall has no caller to attach to. Warn level keeps it when
        // T3CODE_TRACE_MIN_LEVEL is raised to cut trace noise.
        yield* Effect.logWarning(`event loop stalled for ${delayMaxMs} ms`).pipe(
          Effect.withSpan("server.eventLoop.stall", { root: true, level: "Warn", attributes }),
        );
        if (stallSink !== undefined && stallLog !== undefined) {
          yield* encodeStallLine({ time: detectedAt, ...attributes }).pipe(
            Effect.flatMap((line) =>
              Effect.try({
                try: () => stallSink.write(`${line}\n`),
                catch: (cause) =>
                  new RotatingFileSinkError({
                    operation: "write",
                    filePath: stallLog.filePath,
                    cause,
                  }),
              }),
            ),
            Effect.catch(() =>
              Effect.logWarning("event loop stall log write failed", {
                filePath: stallLog.filePath,
              }),
            ),
          );
        }
      }).pipe(sampling.withPermits(1));
      const wait = reportInterval.pipe(Effect.flatMap((ms) => Effect.sleep(Duration.millis(ms))));
      // The first sample includes migrations and bootstrap; skip expected startup stalls.
      yield* wait.pipe(
        Effect.andThen(sampling.withPermits(1)(sample)),
        Effect.andThen(Ref.set(warmedUp, true)),
        Effect.andThen(wait.pipe(Effect.andThen(tick), Effect.forever)),
        Effect.forkScoped,
      );

      return EventLoopMonitor.of({
        latestNoticeableStall: Effect.gen(function* () {
          if (yield* Ref.get(warmedUp)) yield* tick;
          const latest = yield* Ref.get(latestNoticeableStall);
          if (latest === undefined) return undefined;
          const ageMs = DateTime.toEpochMillis(yield* DateTime.now) - latest.detectedAtMs;
          return ageMs <= NOTICEABLE_STALL_MAX_AGE_MS ? latest.stall : undefined;
        }),
      });
    }),
  );
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const settings = yield* runtimePerformanceSettings;
    return layerWith(
      makeNodeSampler,
      {
        filePath: path.join(path.dirname(serverTracePath), "event-loop-stalls.ndjson"),
        maxBytes: STALL_LOG_MAX_BYTES,
      },
      settings.pipe(Effect.map((value) => value.eventLoopReportIntervalMs)),
    );
  }),
);
