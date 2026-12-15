import { threadShellIsIdleForWorktreeCleanup } from "@t3tools/client-runtime/state/models";
import { getWorktreeCleanupOwners } from "@t3tools/shared/worktreeOwnership";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";

import type { Project, ThreadShell } from "./types";

export function getOrphanedWorktreePathForThread(
  threads: ReadonlyArray<
    Pick<ThreadShell, "id" | "worktreePath"> &
      { readonly [Key in "lineage" | "runtime" | "pendingBackgroundTasks" |
        "hasPendingApprovals" | "hasPendingUserInput"]?: ThreadShell[Key] | undefined }
  >,
  threadId: ThreadShell["id"],
  projects: ReadonlyArray<Pick<Project, "workspaceRoot">> = [],
): string | null {
  const targetThread = threads.find((thread) => thread.id === threadId);
  if (!targetThread) {
    return null;
  }

  const targetWorktreePath = targetThread.worktreePath?.trim();
  if (!targetWorktreePath) {
    return null;
  }

  const owners = getWorktreeCleanupOwners(
    threads.filter(
      (thread) =>
        thread.worktreePath !== null &&
        normalizeProjectPathForComparison(thread.worktreePath) ===
          normalizeProjectPathForComparison(targetWorktreePath),
    ).map((thread) => ({ ...thread, lineage: thread.lineage ?? { relationshipToParent: null, parentThreadId: null, rootThreadId: thread.id } })),
    threadId,
    (thread) =>
      thread.lineage !== undefined &&
      thread.runtime !== undefined &&
      thread.pendingBackgroundTasks !== undefined &&
      thread.hasPendingApprovals !== undefined &&
      thread.hasPendingUserInput !== undefined &&
      threadShellIsIdleForWorktreeCleanup({
        runtime: thread.runtime,
        pendingBackgroundTasks: thread.pendingBackgroundTasks,
        hasPendingApprovals: thread.hasPendingApprovals,
        hasPendingUserInput: thread.hasPendingUserInput,
      }),
  );
  // Confirming deletion force-removes the folder, including any project or
  // other thread's checkout inside it.
  const isShared =
    threads.some(
      (thread) =>
        thread.id !== threadId &&
        thread.worktreePath !== null &&
        isSameOrInsideProjectPath(targetWorktreePath, thread.worktreePath) &&
        normalizeProjectPathForComparison(thread.worktreePath) !==
          normalizeProjectPathForComparison(targetWorktreePath),
    ) ||
    projects.some((project) =>
      isSameOrInsideProjectPath(targetWorktreePath, project.workspaceRoot),
    );

  return !isShared && owners.length === 1 ? targetWorktreePath : null;
}

export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) {
    return worktreePath;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  const lastPart = parts[parts.length - 1]?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}
