import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  htmlRenderOutlineBoxes,
  type HtmlRenderOutlineBox,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon, PanelRightOpenIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import type { ChatFileAttachment } from "~/types";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// A frame may load its URL a little after mounting.
const MIN_URL_LIFE_MS = 5 * 60_000;
const MAX_MEASURED_CONTENT_HEIGHTS = 200;

// The height each render's page last reported, so a remounted frame opens at it before its page loads.
const measuredContentHeights = new Map<string, number>();

function rememberContentHeight(attachmentId: string, height: number) {
  measuredContentHeights.delete(attachmentId);
  measuredContentHeights.set(attachmentId, height);
  if (measuredContentHeights.size > MAX_MEASURED_CONTENT_HEIGHTS) {
    const oldest = measuredContentHeights.keys().next().value;
    if (oldest !== undefined) measuredContentHeights.delete(oldest);
  }
}

/**
 * An agent's HTML render inline in the thread: the page itself on the thread's
 * own background, at the server's measured height for this width until the
 * page reports its own. Loading and failure hold the same box so nothing below
 * it moves.
 */
export function HtmlRenderFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onOpen?: (attachment: ChatFileAttachment) => void;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const gt = useGT();
  const { attachmentId, title } = props.htmlRender;
  const defaultMode = useClientSettings((settings) => settings.htmlPreviewDefaultMode);
  const [collapsedOverride, setCollapsed] = useState<boolean | null>(null);
  const collapsed = collapsedOverride ?? defaultMode !== "inline";
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  // Client fonts can exceed the server-measured height and cause nested scrolling.
  const [contentHeight, setContentHeight] = useState(() =>
    measuredContentHeights.get(attachmentId),
  );
  const height = htmlRenderFrameHeight(props.htmlRender, width, contentHeight);
  const fileName = htmlRenderFileName(title);
  const resource = (() => ({
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  }))();
  // Keep the loaded URL stable while the page is mounted.
  const [loaded, setLoaded] = useState<{ src: string; expiresAt: number } | null>(null);
  const assetUrl = useLongLivedAssetUrl(
    !collapsed && loaded === null ? props.environmentId : null,
    resource,
  );
  if (!collapsed && loaded === null && assetUrl._tag === "Success") {
    setLoaded({ src: assetUrl.url, expiresAt: assetUrl.expiresAt });
  }
  const src = loaded?.src ?? null;
  const failed = loaded === null && assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  const [expandedSrc, setExpandedSrc] = useState<string | null>(null);
  // The page stays hidden behind a skeleton until it reports its content.
  const [ready, setReady] = useState(false);
  const showPage = () => setReady(true);
  const fitPage = (contentHeight: number) => {
    rememberContentHeight(attachmentId, contentHeight);
    setContentHeight(contentHeight);
    setReady(true);
  };
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (expandedSrc === null) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expandedSrc, onFullscreenChange]);
  const openPreview = () => {
    props.onOpen?.({
      type: "file",
      id: attachmentId,
      name: fileName,
      mimeType: "text/html",
      // Unknown here; the preview leaves it out.
      sizeBytes: 0,
      htmlRender: true,
    });
    setCollapsed(true);
  };
  const showInline = () => {
    // A collapsed page can outlive its signed URL. Resolve it again before remounting.
    setLoaded(null);
    setContentHeight(undefined);
    setReady(false);
    setCollapsed(false);
  };

  return (
    <div ref={observeBox} className="min-w-0">
      <div className="flex min-w-0 items-center gap-2 py-1">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{title}</span>
        {collapsed ? (
          <Button variant="ghost-muted" size="xs" onClick={showInline}>
            Show inline
          </Button>
        ) : null}
        {props.onOpen ? (
          <Button variant="outline" size="xs" onClick={openPreview}>
            <PanelRightOpenIcon />
            Open preview
          </Button>
        ) : null}
      </div>
      {collapsed ? null : (
        <div className="group/html-render relative" style={{ height }}>
          {!ready && !failed ? (
            <HtmlRenderSkeleton
              title={title}
              height={height}
              outline={htmlRenderOutlineBoxes(props.htmlRender, width)}
            />
          ) : null}
          {src !== null ? (
            <>
              <HtmlRenderDocument
                src={src}
                title={title}
                threadRef={props.threadRef}
                className={cn(
                  "block size-full motion-safe:transition-opacity motion-safe:duration-200",
                  !ready && "opacity-0",
                )}
                containScroll
                onContentHeight={fitPage}
                onLoad={showPage}
                onFullscreenChange={onFullscreenChange}
              />
              <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
                <SharedTooltipTrigger
                  render={
                    <Button
                      aria-label={gt`Open full screen`}
                      size="icon-xs"
                      variant="glass"
                      onClick={async () => {
                        const url =
                          loaded !== null && loaded.expiresAt - Date.now() > MIN_URL_LIFE_MS
                            ? src
                            : await refresh().catch(() => null);
                        if (url !== null) {
                          const fullscreenUrl = new URL(url, window.location.href);
                          fullscreenUrl.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
                          setExpandedSrc(fullscreenUrl.href);
                        } else
                          toastManager.add({
                            type: "error",
                            title: gt`Page unavailable`,
                            description: gt`Reconnect to the environment and try again.`,
                          });
                      }}
                    />
                  }
                  label={
                    <>
                      <T>Open full screen</T>
                    </>
                  }
                  side="left"
                >
                  <Maximize2Icon className="size-3.5" />
                </SharedTooltipTrigger>
              </div>
              {expandedSrc !== null ? (
                <HtmlRenderDialog
                  src={expandedSrc}
                  htmlRender={props.htmlRender}
                  threadRef={props.threadRef}
                  onClose={() => setExpandedSrc(null)}
                />
              ) : null}
            </>
          ) : failed ? (
            <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
              Unable to load {title}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

// Without an outline: one heading, a line of text, and a chart-sized block,
// the shape most pages take, repeated to fill the frame's reserved height.
const SKELETON_SECTION_HEIGHT = 264;

const OUTLINE_BOX_CLASS = {
  media: "rounded-lg bg-muted-foreground/15",
  text: "",
  table: "",
} as const;

const OUTLINE_BAR = "color-mix(in srgb, var(--color-muted-foreground) 15%, transparent)";

// Text lines and table rows are bars painted by one gradient per box, so a
// long page costs one element per block rather than one per line.
function outlineBoxStyle(box: HtmlRenderOutlineBox): React.CSSProperties {
  const style: React.CSSProperties = {
    left: box.x,
    top: box.y,
    width: box.width,
    height: box.height,
  };
  if (box.kind !== "text" && box.kind !== "table") return style;
  const step = box.height / box.lines;
  const bar = Math.min(box.kind === "table" ? 12 : 10, step * 0.6);
  const start = (step - bar) / 2;
  return {
    ...style,
    backgroundImage: `repeating-linear-gradient(to bottom, transparent 0 ${start}px, ${OUTLINE_BAR} ${start}px ${start + bar}px, transparent ${start + bar}px ${step}px)`,
  };
}

/**
 * Holds the frame's place while the page loads: the page's own blocks when the
 * server measured an outline, else a generic page shape. The outline pulses
 * as one layer.
 */
function HtmlRenderSkeleton(props: {
  readonly title: string;
  readonly height: number;
  readonly outline: ReadonlyArray<HtmlRenderOutlineBox>;
}) {
  if (props.outline.length > 0) {
    return (
      <div
        role="status"
        aria-label={`Loading ${props.title}`}
        className="pointer-events-none absolute inset-0 overflow-hidden motion-safe:animate-skeleton"
      >
        {props.outline.map((box) => (
          <div
            key={`${box.kind}:${box.x}:${box.y}:${box.width}:${box.height}`}
            className={cn("absolute", OUTLINE_BOX_CLASS[box.kind])}
            style={outlineBoxStyle(box)}
          />
        ))}
      </div>
    );
  }
  const sections = Math.ceil(props.height / SKELETON_SECTION_HEIGHT);
  return (
    <div
      role="status"
      aria-label={`Loading ${props.title}`}
      className="pointer-events-none absolute inset-0 flex flex-col gap-6 overflow-hidden pt-1"
    >
      {Array.from({ length: sections }, (_, index) => (
        <div key={index} className="flex shrink-0 flex-col gap-2">
          <Skeleton className="h-4 w-2/5" />
          <Skeleton className="h-3 w-3/5" />
          <Skeleton shape="card" className="mt-2 h-40 w-full" />
        </div>
      ))}
    </div>
  );
}
