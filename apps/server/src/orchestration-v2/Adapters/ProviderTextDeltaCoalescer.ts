import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export interface ProviderTextDeltaUpdate {
  readonly turnId: string;
  readonly itemId: string;
  readonly text: string;
  readonly completed: boolean;
  readonly discarded?: true;
}

export interface ProviderTextDeltaCoalescer {
  readonly append: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly delta: string;
  }) => Effect.Effect<void>;
  readonly complete: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly finalText?: string;
    readonly emitEmpty?: boolean;
  }) => Effect.Effect<string>;
  readonly flushTurn: (
    turnId: string,
    discardItem?: (itemId: string) => boolean,
  ) => Effect.Effect<void>;
}

interface BufferedProviderText {
  readonly turnId: string;
  readonly itemId: string;
  text: string;
  dirty: boolean;
}

function providerTextBufferKey(turnId: string, itemId: string): string {
  return `${turnId}\u0000${itemId}`;
}

interface ProviderTextDeltaCoalescerOptions {
  readonly flushIntervalMs: number | Effect.Effect<number>;
    readonly emit: (update: ProviderTextDeltaUpdate) => Effect.Effect<void>;
}

const makeTurnTextDeltaCoalescer = Effect.fn("makeTurnTextDeltaCoalescer")(function* (
  input: ProviderTextDeltaCoalescerOptions,
): Effect.fn.Return<ProviderTextDeltaCoalescer, never, Scope.Scope> {
    const buffered = new Map<string, BufferedProviderText>();
    let flushScheduled = false;
    const flushLock = yield* Semaphore.make(1);
    const coalescerScope = yield* Effect.scope;
  const interval =
    typeof input.flushIntervalMs === "number"
      ? Effect.succeed(input.flushIntervalMs)
      : input.flushIntervalMs;

    const drain = (options: {
      readonly predicate: (message: BufferedProviderText) => boolean;
      readonly completed: boolean;
      readonly onlyDirty: boolean;
      readonly releaseSchedule?: boolean;
      readonly discardItem?: (itemId: string) => boolean;
    }) =>
      flushLock.withPermit(
        Effect.gen(function* () {
          const updates: Array<ProviderTextDeltaUpdate> = [];
          const matchedKeys: Array<string> = [];
          for (const [key, message] of buffered) {
            if (!options.predicate(message) || (options.onlyDirty && !message.dirty)) {
              continue;
            }
            matchedKeys.push(key);
            const discarded = options.discardItem?.(message.itemId) === true;
            updates.push({
              turnId: message.turnId,
              itemId: message.itemId,
              text: discarded ? "" : message.text,
              completed: options.completed,
              ...(discarded ? { discarded: true as const } : {}),
            });
          }
          const emitUpdates = Effect.forEach(updates, input.emit, { discard: true });
          yield* options.releaseSchedule === true
            ? emitUpdates.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    flushScheduled = false;
                  }),
                ),
              )
            : emitUpdates;
          for (const key of matchedKeys) {
            if (options.completed) {
              buffered.delete(key);
            } else {
              const message = buffered.get(key);
              if (message !== undefined) message.dirty = false;
            }
          }
        }),
      );

    const flushDirty = drain({
      predicate: () => true,
      completed: false,
      onlyDirty: true,
      releaseSchedule: true,
    });

    return {
      append: ({ turnId, itemId, delta }) =>
        delta.length === 0
          ? Effect.void
          : Effect.uninterruptible(
              Effect.gen(function* () {
                const shouldSchedule = yield* flushLock.withPermit(
                  Effect.sync(() => {
                    const key = providerTextBufferKey(turnId, itemId);
                    const existing = buffered.get(key);
                    if (existing !== undefined) {
                      existing.text += delta;
                      existing.dirty = true;
                    } else {
                      buffered.set(key, {
                        turnId,
                        itemId,
                        text: delta,
                        dirty: true,
                      });
                    }
                    if (flushScheduled) return false;
                    flushScheduled = true;
                    return true;
                  }),
                );
                if (shouldSchedule) {
                yield* interval.pipe(
                  Effect.flatMap((ms) => Effect.sleep(Duration.millis(Math.max(1, ms)))),
                    Effect.andThen(flushDirty),
                    Effect.interruptible,
                    Effect.forkIn(coalescerScope),
                  );
                }
              }),
            ),
      complete: ({ turnId, itemId, finalText, emitEmpty = true }) =>
        flushLock.withPermit(
          Effect.gen(function* () {
            const key = providerTextBufferKey(turnId, itemId);
            const existing = buffered.get(key);
            const text = finalText !== undefined ? finalText : (existing?.text ?? "");
            if (emitEmpty || text.length > 0) {
              yield* input.emit({ turnId, itemId, text, completed: true });
            }
            buffered.delete(key);
            return text;
          }),
        ),
      flushTurn: (turnId, discardItem) =>
        drain({
          predicate: (message) => message.turnId === turnId,
          completed: true,
          onlyDirty: false,
        ...(discardItem === undefined ? {} : { discardItem }),
        }),
  };
});

export const makeProviderTextDeltaCoalescer = Effect.fn("makeProviderTextDeltaCoalescer")(
  function* (
    input: ProviderTextDeltaCoalescerOptions,
  ): Effect.fn.Return<ProviderTextDeltaCoalescer, never, Scope.Scope> {
    const scope = yield* Effect.scope;
    const turns = new Map<string, ProviderTextDeltaCoalescer>();
    const creationLock = yield* Semaphore.make(1);
    // Delta calls already have adapter tracing; avoid a span per chunk.
    const getTurn = Effect.fnUntraced(function* (turnId: string) {
      return yield* creationLock.withPermit(
        Effect.gen(function* () {
          const existing = turns.get(turnId);
          if (existing) return existing;
          const coalescer = yield* makeTurnTextDeltaCoalescer(input).pipe(
            Effect.provideService(Scope.Scope, scope),
          );
          turns.set(turnId, coalescer);
          return coalescer;
        }),
      );
    });
    return {
      append: (update) =>
        getTurn(update.turnId).pipe(Effect.flatMap((turn) => turn.append(update))),
      complete: (update) =>
        getTurn(update.turnId).pipe(Effect.flatMap((turn) => turn.complete(update))),
      flushTurn: (turnId, discardItem) =>
        creationLock.withPermit(Effect.sync(() => turns.get(turnId))).pipe(
          Effect.flatMap((turn) =>
            turn === undefined
              ? Effect.void
              : turn.flushTurn(turnId, discardItem).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (turns.get(turnId) === turn) turns.delete(turnId);
                    }),
                  ),
                ),
          ),
        ),
    };
  },
);
