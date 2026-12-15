import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as Ref from "effect/Ref";
import * as EventLoopMonitor from "./EventLoopMonitor.ts";

const ms = (value: number) => value * 1e6;

// Node includes the native sampling interval in each reported gap.
const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxNs: ms(4_970),
  delayP95Ns: ms(35),
  delayP99Ns: ms(120),
  delayMeanNs: ms(25),
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: 219.43,
  cpuCount: 18,
};

// Over the threshold as read, but not once the resolution is subtracted.
const quiet: EventLoopMonitor.EventLoopReadings = { ...stalled, delayMaxNs: ms(20) };

// The first sample covers startup, so the monitor discards it.
const monitor = (
  samples: Array<EventLoopMonitor.EventLoopReadings>,
  stallLog: EventLoopMonitor.StallLogOptions = { filePath: "\0", maxBytes: 1 },
) =>
  Layer.build(
    EventLoopMonitor.layerWith(
      Effect.succeed(Effect.sync(() => samples.shift() ?? quiet)),
      stallLog,
    ),
  );

describe("EventLoopMonitor", () => {
  it.effect("changes reporting cadence at the next timer boundary", () =>
    Effect.gen(function* () {
      const interval = yield* Ref.make(5000);
      let samples = 0;
      yield* Layer.build(
        EventLoopMonitor.layerWith(
          Effect.succeed(
            Effect.sync(() => {
              samples++;
              return quiet;
            }),
          ),
          Ref.get(interval),
        ),
      );
      yield* TestClock.adjust("1 second");
      yield* Ref.set(interval, 10000);
      yield* TestClock.adjust("4 seconds");
      assert.equal(samples, 1);
      yield* TestClock.adjust("9 seconds");
      assert.equal(samples, 1);
      yield* TestClock.adjust("1 second");
      assert.equal(samples, 2);
    }),
  );

  it.effect("records a warning span only for samples that saw a stall", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* Effect.gen(function* () {
        // The default stall log path cannot open, and the span must still be recorded.
        yield* monitor([stalled, quiet, stalled]);
        yield* TestClock.adjust("60 seconds");
        assert.lengthOf(spans, 1);
        yield* TestClock.adjust("30 seconds");
      }).pipe(Effect.scoped, Effect.withTracer(tracer));

      assert.deepStrictEqual(
        spans.map((span) => span.name),
        ["server.eventLoop.health", "server.eventLoop.health", "server.eventLoop.stall"],
      );
      const span = spans.at(-1);
      assert.deepStrictEqual(Object.fromEntries(span!.attributes), {
        delayMaxMs: 4_950,
        utilization: 0.18,
        cpuUserMs: 310,
        cpuSystemMs: 96,
        majorPageFaults: 8_412,
        minorPageFaults: 20_031,
        involuntaryContextSwitches: 57,
        rssMb: 1536,
      });
      assert.deepStrictEqual(
        span!.events.map(([name, , attributes]) => [name, attributes["effect.logLevel"]]),
        [["event loop stalled for 4950 ms", "WARN"]],
      );
    }),
  );

  it.effect("keeps each stall as one line in a capped stall log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-event-loop-" });
      const filePath = `${directory}/event-loop-stalls.ndjson`;
      // Room for one line, so each new stall rotates the last one into the backup.
      yield* monitor([stalled, stalled, stalled, { ...stalled, delayMaxNs: ms(6_020) }], {
        filePath,
        maxBytes: 300,
      });
      yield* TestClock.adjust("120 seconds");

      const lines = (yield* fs.readFileString(filePath)).trim().split("\n");
      assert.deepStrictEqual(
        lines.map((line) => JSON.parse(line)),
        [
          {
            time: "1970-01-01T00:02:00.000Z",
            delayMaxMs: 6_000,
            utilization: 0.18,
            cpuUserMs: 310,
            cpuSystemMs: 96,
            majorPageFaults: 8_412,
            minorPageFaults: 20_031,
            involuntaryContextSwitches: 57,
            rssMb: 1536,
          },
        ],
      );
      assert.lengthOf((yield* fs.readFileString(`${filePath}.1`)).trim().split("\n"), 1);
      assert.isFalse(yield* fs.exists(`${filePath}.2`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("warns when a stall cannot be written to the stall log", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(Array.isArray(message) ? message[0] : message);
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // A directory at the log path opens, but every append to it fails. The cap
      // is large so the sink never rotates the directory out of the way.
      const filePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-event-loop-" });
      yield* monitor([stalled, stalled], { filePath, maxBytes: 1024 * 1024 });
      yield* TestClock.adjust("60 seconds");
      assert.deepStrictEqual(warnings, [
        "event loop stalled for 4950 ms",
        "event loop stall log write failed",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(600_000),
      activeMs: 900,
    };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_980);
  });
});



describe("makeLagTracker", () => {
  it("reports a stall that starts right after an on-demand sample", () => {
    const lag = EventLoopMonitor.makeLagTracker(1_000, 0);
    for (let now = 1_000; now <= 20_000; now += 1_000) lag.tick(now);
    // A connecting client samples, then the loop blocks until the scheduled sample runs.
    assert.strictEqual(lag.take(20_000), 0);
    assert.strictEqual(lag.take(35_200), 14_200);
    lag.tick(35_210);
    assert.strictEqual(lag.take(36_000), 0);
  });

  it.effect("records subsecond delay percentiles without a stall warning", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* Effect.gen(function* () {
        yield* Layer.build(
          EventLoopMonitor.layerWith(
            Effect.succeed(
              Effect.succeed({
                ...stalled,
                delayMaxNs: ms(370),
              }),
            ),
          ),
        );
        yield* TestClock.adjust("60 seconds");
      }).pipe(Effect.scoped, Effect.withTracer(tracer));
      assert.deepStrictEqual(
        spans.map((span) => span.name),
        ["server.eventLoop.health"],
      );
      assert.deepStrictEqual(Object.fromEntries(spans[0]!.attributes), {
        delayMaxMs: 350,
        delayP95Ms: 15,
        delayP99Ms: 100,
        delayMeanMs: 5,
        idleGapDetected: false,
        utilization: 0.176,
      });
    }),
  );
});
