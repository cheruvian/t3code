import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

// Turns reach orchestration only as `provider_turn.updated` events, so tests read them there.
export function trackProviderTurns(
  runtime: Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "events">,
) {
  const turns = new Map<string, OrchestrationV2ProviderTurn>();
  const events = runtime.events.pipe(
    Stream.tap((event) =>
      Effect.sync(() => {
        if (event.type === "provider_turn.updated") {
          turns.set(event.providerTurn.id, event.providerTurn);
        }
      }),
    ),
  );
  const awaitTurns = Effect.fnUntraced(function* (
    predicate: (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) => boolean,
  ) {
    const seen = () => [...turns.values()];
    if (!predicate(seen())) {
      yield* events.pipe(
        Stream.takeUntil(() => predicate(seen())),
        Stream.runDrain,
      );
    }
    return seen();
  });
  const awaitLatestTurn = (
    predicate: (turn: OrchestrationV2ProviderTurn) => boolean = () => true,
  ) =>
    awaitTurns((seen) => seen.length > 0 && predicate(seen.at(-1)!)).pipe(
      Effect.map((seen) => seen.at(-1)!),
    );
  return { events, awaitTurns, awaitLatestTurn };
}
