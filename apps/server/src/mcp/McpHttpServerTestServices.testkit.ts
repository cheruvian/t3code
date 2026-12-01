import * as Layer from "effect/Layer";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { GitManager } from "../git/GitManager.ts";
import { HandoffImport } from "../peer/handoff/HandoffImport.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { IssueService } from "../issue/IssueService.ts";
import { MilestoneHub } from "../milestones/MilestoneHub.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { ThreadHandoff } from "../peer/handoff/ThreadHandoff.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { layer as threadViewersLayer } from "../orchestration-v2/ThreadViewers.ts";
import { Workflows } from "../workflows/Workflows.ts";

/** Services outside the endpoint registration scenarios. Unexpected calls fail the test. */
export const unrelatedToolkitServices = Layer.mergeAll(
  Layer.mock(FeedbackStore)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(HandoffImport)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(MilestoneHub)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(ThreadHandoff)({}),
  Layer.mock(ThreadImportService)({}),
  Layer.mock(ThreadIssueService)({}),
  threadViewersLayer,
  Layer.mock(Workflows)({}),
);
