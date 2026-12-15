import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts";

import {
  buildSidebarThreadMenuItems,
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });
});

describe("buildDraftActionMenuItems", () => {
  it("offers only the copy values the draft has", () => {
    const items = buildDraftActionMenuItems({ hasPath: false, hasBranch: true, hasProject: true });
    expect(items[0]).toMatchObject({ id: "copy", disabled: false });
    expect(items[0]?.children?.map((item) => item.id)).toEqual(["copy-branch"]);

    const noCopy = buildDraftActionMenuItems({
      hasPath: false,
      hasBranch: false,
      hasProject: true,
    });
    expect(noCopy[0]).toMatchObject({ id: "copy", disabled: true, children: [] });
  });

  it("drops project settings without a project and keeps discard last", () => {
    const items = buildDraftActionMenuItems({ hasPath: true, hasBranch: false, hasProject: false });
    expect(items.map((item) => item.id)).toEqual(["copy", "discard"]);
    expect(items.at(-1)).toMatchObject({ label: "Discard draft", destructive: true });
  });
});

it.each(["Checking destinations…", "No eligible destinations"])(
  "shows disabled transfer discovery feedback: %s",
  (moveUnavailableLabel) => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      moveDestinations: [],
      moveUnavailableLabel,
    });
    const transfer = items.find((item) => item.id === "move-environment");
    expect(transfer?.label).toBe(moveUnavailableLabel);
    expect(transfer?.disabled).toBe(true);
    expect(transfer).not.toHaveProperty("children");
  },
);
