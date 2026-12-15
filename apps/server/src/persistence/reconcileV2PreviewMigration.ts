import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Published upstream ids after the shared migration 40, before fork-only additions. */
const upstreamNames = [
  "AuthSessionClientConnection",
  "ProjectionThreadLinkedPullRequest",
  "ProjectionThreadsUnsettledAt",
  "ClearAutomaticProjectModelDefaults",
  "ProjectionProjectsAutoPull",
  "RepairAutomaticSettlementTimestamps",
  "ProjectionProjectIcon",
  "ProjectionThreadBranchPullRequest",
  "ProjectionThreadsActiveOrderKey",
  "ProjectionThreadPullRequests",
  "ProjectionThreadMessageContext",
  "ProjectionThreadTitleState",
  "PullRequestFilesViewed",
  "ProjectionThreadsAutoSettleDisabledAt",
  "OrchestrationV2",
  "RemoveRedundantProjectionIndexes",
  "ScheduledTaskWebhooks",
  "WebhookRelayDeliveries",
  "McpAppModelContext",
  "ThreadSnapshotWindowIndexes",
  "PullRequestReviewGuides",
  "ThreadFailureLookupIndex",
  "DropUnusedV1Projections",
  "CanonicalizeThreadPullRequestLinks",
  "CodexUsageNativeTurnIndex",
  "RepairClientSettlementTimestamps",
  "WebhookDedupe",
  "ShellStopRequestIndex",
  "ThreadMessageSearch",
  "PeerLinks",
  "PeerLinkFence",
  "WaitingLinkRequestIndex",
  "ActiveTurnItemIndexes",
  "ExcludeAttachmentPlaceholdersFromSearch",
  "SubagentDeliveryState",
  "ProjectionProjectsPinArchive",
  "RepairBooleanSettledOverride",
  "DropOrchestrationEventCorrelationIndex",
  "DelegatedRecoveryIndexes",
  "ScheduledTaskThreadMode",
  "ProjectionMessageSearchText",
  "TurnItemConversationIndex",
  "CommandReadIndexes",
  "LastExecutedRunIndex",
  "TurnItemCounts",
  "QueuedTurnInputIndex",
  "ProjectionProjectsCustomTitle",
  "TurnItemTypeStatusIndex",
  "ShellThreadReadIndexes",
  "AuthConnectDevices",
  "AuthConnectDeniedRequests",
  "QueuedTurnInputIndexJsonValid",
  "ProviderTurnAttemptIndex",
  "TurnItemMessageOrdinalIndex",
  "TurnItemInlineWorkOutput",
  "RepairStaleTitleRegeneration",
  "IssueTrackerBindings",
  "ActiveShellIndexIndexes",
  "BackgroundRecoveryIndexes",
  "TurnStartReadIndexes",
  "DelegatedTaskReadIndexes",
  "ThreadItemCounts",
  "IssueTrackerAdditionalScopes",
  "ProjectionProjectsTrackedFolders",
  "TaskFolders",
  "WorktreePathKeyIndex",
  "DeferredSlashCommandIndex",
  "AgentFeedback",
  "IssueTrackerAccounts",
  "Workflows",
  "SupersededRunAttemptIndex",
  "LayoutCommandApprovals",
  "WorkflowSkippedRuns",
  "WorkflowRunIndexes",
  "WorkflowRunTags",
  "ForkHistoryMembership",
  "WorkflowMailSender",
  "WorkflowPools",
  "WorkflowRunSubject",
  "PeerLinkReachabilityErrors",
  "AgentFeedbackErrorCode",
  "WorkflowOpenedRunReceipts",
  "WorkflowRunTagIndex",
  "PullRequestThreadIndex",
  "WorkflowRunReferenceLookup",
  "ScheduledTaskPendingOutcome",
  "ScheduledRunPromptIndex",
  "RunRestartContinuationIndex",
  "PendingSettleScripts",
  "CleanMessageSearchIndex",
  "WorkflowRunResultPreviews",
  "DropCommandReceiptSequenceIndex",
  "StripStoredToolOutputImageBytes",
  "RefreshLinkLabelSearchText",
  "ScheduledTaskGateScript",
  "DropUnusedNodeAndTurnItemIndexes",
  "EffectClaimIndex",
  "ActiveShellIndexDelegatedFrom",
  "TurnItemFoldPlanningIndexes",
  "LimitRecoveryWakeIndex",
  "PendingHandoffIndex",
  "ThreadWorktreeLookupIndex",
  "IssueThreadIndex",
  "ScheduledTaskSendMode",
];

type MigrationRow = { readonly id: number; readonly name: string };

// Previews used V2 ids 53/54; preserve their schema and import progress while reserving main's ids.
function v2PreviewId(history: ReadonlyArray<MigrationRow>): number | "invalid" | undefined {
  const later = history.filter((row) => row.id >= 53);
  const legacy = later.find(
    (row) => row.name === "OrchestrationV2" && (row.id === 53 || row.id === 54),
  );
  if (!legacy) return undefined;
  const valid = later.every(
    (row) =>
      row === legacy ||
      (legacy.id === 54 &&
        ((row.id === 53 && row.name === "PullRequestFilesViewed") ||
          (row.id === 55 && row.name === "RemoveRedundantProjectionIndexes"))),
  );
  return valid ? legacy.id : "invalid";
}

/** The history as startup's preview reconciliation leaves it, or null when startup rejects it. */
export function reconciledV2PreviewHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const previewId = v2PreviewId(history);
  if (previewId === undefined) return history;
  if (previewId === "invalid") return null;
  return [
    ...history.filter((row) => row.id < 53),
    { id: 53, name: "PullRequestFilesViewed" },
    { id: 54, name: "ProjectionThreadsAutoSettleDisabledAt" },
    { id: 55, name: "OrchestrationV2" },
    ...(history.some((row) => row.id === 55)
      ? [{ id: 56, name: "RemoveRedundantProjectionIndexes" }]
      : []),
  ];
}

/** History startup can reconcile to this fork, without opening or modifying a database. */
export function reconciledForkMigrationHistory(
  history: ReadonlyArray<MigrationRow>,
  manifest: ReadonlyArray<readonly [number, string]>,
): ReadonlyArray<MigrationRow> | null {
  const forkNames = new Map(manifest);
  const matches = (names: ReadonlyMap<number, string>) =>
    history.every((row, index) => row.id === index + 1 && names.get(row.id) === row.name);
  if (matches(forkNames) || history.some((row) => row.id === 41 && row.name === forkNames.get(41)))
    return history;
  const upstream = new Map(manifest.filter(([id]) => id <= 40));
  upstreamNames.forEach((name, index) => upstream.set(index + 41, name));
  const preview53 = new Map([...upstream].filter(([id]) => id <= 52));
  preview53.set(53, "OrchestrationV2");
  const preview54 = new Map([...upstream].filter(([id]) => id <= 53));
  preview54.set(54, "OrchestrationV2");
  preview54.set(55, "RemoveRedundantProjectionIndexes");
  const earlyFork = new Map(manifest.filter(([id]) => id <= 38));
  earlyFork.set(39, "ProviderSessionGenerations");
  earlyFork.set(40, "ServerDrainState");
  return [upstream, preview53, preview54, earlyFork].some(matches)
    ? manifest.map(([id, name]) => ({ id, name }))
    : null;
}

/** Reconcile known upstream ledgers atomically; never renumber a published fork ledger. */
export const reconcileV2PreviewMigration = Effect.fn("reconcileV2PreviewMigration")(function* <
  E,
  R,
>(entries: ReadonlyArray<readonly [number, string, Effect.Effect<unknown, E, R>]>) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables =
        yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'`;
      if (tables.length === 0) return [];
      const history = yield* sql<{
        readonly migration_id: number;
        readonly name: string;
        readonly created_at: string;
      }>`
      SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id
    `;
      const forkNames = new Map(entries.map(([id, name]) => [id, name]));
      const matches = (names: ReadonlyMap<number, string>) =>
        history.every(
          (row, index) =>
            row.migration_id === index + 1 && names.get(row.migration_id) === row.name,
        );
      if (matches(forkNames)) return [];
      // A fork ledger keeps its published IDs, including extensions written by
      // later builds. The runner validates required fork IDs before migrating.
      if (history.some((row) => row.migration_id === 41 && row.name === forkNames.get(41)))
        return [];
      if (
        reconciledForkMigrationHistory(
          history.map((row) => ({ id: row.migration_id, name: row.name })),
          entries.map(([id, name]) => [id, name] as const),
        ) === null
      ) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message:
            "Cannot upgrade an unrecognized migration ledger; database history was left unchanged.",
        });
      }
      const recorded = new Map(history.map((row) => [row.name, row]));
      const executed: Array<readonly [number, string]> = [];
      // Keep the existing V2 schema and lazy-import progress. Run only absent
      // migrations, including fork additions below upstream's highest recorded id.
      for (const [id, name, migration] of entries) {
        if (recorded.has(name)) continue;
        yield* migration;
        executed.push([id, name]);
      }
      yield* sql`DELETE FROM effect_sql_migrations`;
      for (const [id, name] of entries) {
        const original = recorded.get(name);
        if (original) {
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES (${id}, ${name}, ${original.created_at})`;
        } else {
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
        }
      }
      return executed;
    }),
  );
});
