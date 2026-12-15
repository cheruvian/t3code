import {
  clampPreviewMiniPlayerPosition,
  PREVIEW_MINI_PLAYER_MIN_SIZE,
  resolvePreviewMiniPlayerFrame,
  type PreviewMiniPlayerFrame,
  type PreviewMiniPlayerObstacles,
} from "../preview/previewMiniPlayerLayout";
import type { PreviewMiniPlayerPosition, PreviewMiniPlayerSize } from "~/previewMiniPlayerStore";

export interface ChatCanvasPreview {
  readonly key: string;
  readonly width: number | null;
  readonly position: PreviewMiniPlayerPosition | null;
  readonly source: PreviewMiniPlayerSize;
  readonly lastInteraction?: "drag" | "resize" | undefined;
}

const GAP = 12;
// Minimum space between chat and the workspace card. Chat stays centered while
// the card fits beside it with this much room.
export const DETAILS_CARD_CLEARANCE = 32;

/** Pure geometry shared by the conversation, composer, workspace card, and floating preview. */
export function resolveChatCanvasLayout({
  container,
  preview,
  padding = 48,
  maxChatWidth = 768,
  maxHtmlPreviewWidth = maxChatWidth,
  minChatWidth = 640,
  composerHeight = 0,
  detailsCard = null,
  findBar = null,
}: {
  container: PreviewMiniPlayerSize;
  preview: ChatCanvasPreview | null;
  padding?: number;
  maxChatWidth?: number;
  maxHtmlPreviewWidth?: number;
  minChatWidth?: number;
  composerHeight?: number;
  detailsCard?: PreviewMiniPlayerObstacles["detailsCard"];
  /** The open find bar. It only keeps the floating preview clear; chat stays put. */
  findBar?: PreviewMiniPlayerObstacles["detailsCard"];
}) {
  const centeredWidth = Math.max(0, Math.min(maxChatWidth, container.width - padding * 2));
  // Keep chat centered until a workspace card requires room on either side.
  const cardOnLeft = detailsCard !== null && detailsCard.right <= container.width / 2;
  const laneLeft = cardOnLeft ? detailsCard.right + DETAILS_CARD_CLEARANCE : padding;
  const laneRight =
    detailsCard && !cardOnLeft
      ? detailsCard.left - DETAILS_CARD_CLEARANCE
      : container.width - padding;
  const normalWidth = Math.max(0, Math.min(centeredWidth, laneRight - laneLeft));
  const canvasCenterLeft = (container.width - normalWidth) / 2;
  const normalLeft = Math.max(laneLeft, Math.min(canvasCenterLeft, laneRight - normalWidth));
  const placeChat = (left: number, width: number) => ({
    left,
    width,
    insetStart: Math.max(0, left * 2 + width - container.width),
    insetEnd: Math.max(0, container.width - left * 2 - width),
  });
  let chat = placeChat(normalLeft, normalWidth);
  let frame: PreviewMiniPlayerFrame | null = null;
  let overlapsChat = false;
  if (preview && container.width > 0 && container.height > 0) {
    const explicitlySized = preview.width !== null;
    const canReflowChat =
      normalWidth === centeredWidth &&
      container.width > padding + minChatWidth + PREVIEW_MINI_PLAYER_MIN_SIZE.width + GAP * 2;
    frame = resolvePreviewMiniPlayerFrame({ ...preview, container });
    // Reserve a chat lane only if the preview still has room to drag.
    const minimumPreviewX =
      explicitlySized ||
      !canReflowChat ||
      container.width <= laneLeft + minChatWidth + frame.width + GAP * 2
        ? GAP
        : laneLeft + minChatWidth + GAP;
    // New players start beside the composer, with the workspace card above them.
    if (preview.position === null) frame = { ...frame, y: container.height - frame.height - GAP };
    if (explicitlySized && composerHeight > 0) {
      // Lift the preview while chat uses its remaining shrink room, reaching
      // the composer's top before the preview enters the readable chat lane.
      const laneWidth = Math.min(normalWidth, minChatWidth);
      const transitionWidth = Math.max(GAP, normalWidth - laneWidth);
      const lift = Math.min(
        1,
        Math.max(0, (laneLeft + normalWidth + GAP - frame.x) / transitionWidth),
      );
      if (lift > 0) {
        frame = resolvePreviewMiniPlayerFrame({
          width: frame.width,
          position: frame,
          source: preview.source,
          container: {
            ...container,
            height: Math.max(GAP * 2 + 1, container.height - composerHeight * lift),
          },
        });
      }
    }
    const findBarObstacles = findBar ? { detailsCard: findBar, composer: null } : undefined;
    const preferredFrame = {
      ...frame,
      ...clampPreviewMiniPlayerPosition(frame, container, frame, findBarObstacles, minimumPreviewX),
    };
    // A resize keeps its anchored edge and consumes card height first. A drag
    // clears the full card whenever it can, so moving alone never folds it.
    // The find bar can be wider than the inline card when the root font is enlarged.
    const dragObstacle =
      detailsCard && findBar
        ? {
            left: Math.min(detailsCard.left, findBar.left),
            right: Math.max(detailsCard.right, findBar.right),
            bottom: Math.max(detailsCard.bottom, findBar.bottom),
          }
        : (detailsCard ?? findBar);
    const cardObstacle =
      preview.position === null || preview.lastInteraction === "drag" ? dragObstacle : findBar;
    frame = {
      ...frame,
      ...clampPreviewMiniPlayerPosition(
        frame,
        container,
        frame,
        { detailsCard: cardObstacle, composer: null },
        minimumPreviewX,
      ),
    };
    const rightLane = (left: number, width: number) => ({
      left,
      width,
      insetStart: left - padding,
      insetEnd: Math.max(0, container.width - padding - left - width),
    });
    const chatBeside = (player: PreviewMiniPlayerFrame) => {
      const normalRight = normalLeft + normalWidth;
      if (player.x >= normalRight + GAP) return chat;
      if (!canReflowChat) return null;
      const width = Math.min(maxChatWidth, player.x - GAP - laneLeft);
      if (width < minChatWidth) {
        const start = player.x + player.width + GAP;
        if (start <= normalLeft) return chat;
        const endWidth = Math.min(maxChatWidth, laneRight - start);
        return endWidth >= minChatWidth ? rightLane(start, endWidth) : null;
      }
      const left = Math.min(normalLeft, player.x - GAP - width);
      return placeChat(left, width);
    };
    let nextChat = chatBeside(frame);
    // Clearing the full card must also leave a readable chat. If only the
    // preferred position does, keep the resized player and let the card fold.
    if (!nextChat && detailsCard) {
      nextChat = chatBeside(preferredFrame);
      if (nextChat) frame = preferredFrame;
    }
    if (nextChat) chat = nextChat;
    else overlapsChat = true;
    if (overlapsChat && explicitlySized && canReflowChat) {
      const width = Math.min(normalWidth, minChatWidth);
      const previewOnLeft = frame.x + frame.width / 2 < (laneLeft + laneRight) / 2;
      chat = previewOnLeft ? rightLane(laneRight - width, width) : placeChat(laneLeft, width);
    } else if (overlapsChat) {
      const obstacles = {
        detailsCard: cardObstacle,
        composer: { left: chat.left, right: chat.left + chat.width, height: composerHeight },
      };
      frame = resolvePreviewMiniPlayerFrame({ ...preview, container, obstacles });
      frame = {
        ...frame,
        ...clampPreviewMiniPlayerPosition(
          preview.position ?? { x: frame.x, y: container.height - frame.height - GAP },
          container,
          frame,
          obstacles,
          minimumPreviewX,
        ),
      };
      // If the full card and composer leave no slot, keep typing usable while
      // the card folds to the remaining height above this fallback frame.
      if (
        frame.x < obstacles.composer.right &&
        frame.x + frame.width > obstacles.composer.left &&
        frame.y + frame.height > container.height - composerHeight
      ) {
        frame = {
          ...frame,
          ...clampPreviewMiniPlayerPosition(
            frame,
            container,
            frame,
            { composer: obstacles.composer, detailsCard: findBar },
            minimumPreviewX,
          ),
        };
      }
    }
  }
  const overlapsDetailsCard = Boolean(
    frame &&
    detailsCard &&
    frame.x < detailsCard.right &&
    frame.x + frame.width > detailsCard.left &&
    frame.y < detailsCard.bottom,
  );
  // A wider HTML preview stays centered on the chat column while that fits, and
  // clear of the details card and a mini player on either side of the chat column.
  const playerOnLeft = frame !== null && frame.x + frame.width + GAP <= chat.left;
  const laneStart = frame && playerOnLeft ? frame.x + frame.width + GAP : padding;
  const laneEnd = frame && !playerOnLeft ? Math.min(laneRight, frame.x - GAP) : laneRight;
  const htmlPreviewWidth = overlapsChat ? 0 : Math.min(maxHtmlPreviewWidth, laneEnd - laneStart);
  const htmlPreview =
    htmlPreviewWidth > chat.width
      ? {
          left: Math.max(
            laneStart,
            Math.min(chat.left + (chat.width - htmlPreviewWidth) / 2, laneEnd - htmlPreviewWidth),
          ),
          width: htmlPreviewWidth,
        }
      : { left: chat.left, width: chat.width };
  return { chat, htmlPreview, frame, overlapsChat, overlapsDetailsCard };
}
