import {
  DEFAULT_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
  type BrowserProfile,
  type ScopedThreadRef,
  type DesktopPreviewTabDefaults,
  type PreviewAppearancePreference,
  type PreviewViewportSetting,
  type PreviewZoomFactor,
} from "@t3tools/contracts";

import {
  ensureClientSettingsHydrated,
  getClientSettings,
  useClientSettings,
  updateClientSettings,
} from "~/hooks/useSettings";

import { resolveResponsiveBrowserViewportSize } from "./browserViewportLayout";

export interface BrowserDefaults {
  readonly viewport: PreviewViewportSetting;
  readonly zoomFactor: PreviewZoomFactor;
  readonly appearance: PreviewAppearancePreference;
  readonly autoShowFloatingPreview: boolean;
  readonly profiles: ReadonlyArray<BrowserProfile>;
  readonly profileId: string;
}

export function browserDefaultScopeKeys(thread: ScopedThreadRef, projectId?: string | null) {
  return {
    thread: JSON.stringify([thread.environmentId, "thread", thread.threadId]),
    project: projectId ? JSON.stringify([thread.environmentId, "project", projectId]) : undefined,
  };
}

export async function setScopedBrowserDefault(scope: string, profileId?: string) {
  await ensureClientSettingsHydrated();
  const ids = { ...getClientSettings().browserScopedDefaultProfileIds };
  if (profileId === undefined) delete ids[scope];
  else ids[scope] = profileId;
  await updateClientSettings({ browserScopedDefaultProfileIds: ids });
}

const toBrowserDefaults = (
  settings: {
    readonly browserDefaultViewport: PreviewViewportSetting;
    readonly browserDefaultZoomFactor: PreviewZoomFactor;
    readonly browserDefaultAppearance: PreviewAppearancePreference;
    readonly browserAutoShowFloatingPreview: boolean;
    readonly browserProfiles: ReadonlyArray<BrowserProfile>;
    readonly browserDefaultProfileId: string;
    readonly browserScopedDefaultProfileIds?: Readonly<Record<string, string>>;
  },
  scopes: ReadonlyArray<string | undefined> = [],
): BrowserDefaults => {
  const profiles = resolveBrowserProfiles(settings.browserProfiles);
  return {
    viewport: settings.browserDefaultViewport,
    zoomFactor: settings.browserDefaultZoomFactor,
    appearance: settings.browserDefaultAppearance,
    autoShowFloatingPreview: settings.browserAutoShowFloatingPreview,
    profiles,
    profileId:
      [
        ...scopes.map((key) =>
          key === undefined ? undefined : settings.browserScopedDefaultProfileIds?.[key],
        ),
        settings.browserDefaultProfileId,
      ].find((id) =>
        profiles.some((profile) => profile.id === id && profile.kind !== "incognito"),
      ) ?? DEFAULT_BROWSER_PROFILE_ID,
  };
};

export function getBrowserDefaults(): BrowserDefaults {
  return toBrowserDefaults(getClientSettings());
}

/** New tabs retain their initial defaults, so wait for settings hydration. Read failures reject. */
export async function resolveBrowserDefaults(
  scopes?: ReadonlyArray<string | undefined>,
): Promise<BrowserDefaults> {
  await ensureClientSettingsHydrated();
  return toBrowserDefaults(getClientSettings(), scopes);
}

export function useBrowserDefaults(scopes?: ReadonlyArray<string | undefined>): BrowserDefaults {
  return useClientSettings((settings) => toBrowserDefaults(settings, scopes));
}

export function browserDefaultTabState(defaults: BrowserDefaults): DesktopPreviewTabDefaults {
  return { zoomFactor: defaults.zoomFactor, colorScheme: defaults.appearance };
}

const FALLBACK_RESPONSIVE_VIEWPORT_SIZE = { width: 1024, height: 768 } as const;

export function browserResponsiveViewportForToggle(input: {
  readonly defaults?: BrowserDefaults;
  readonly panelRect: { readonly width: number; readonly height: number } | null;
  readonly zoomFactor: number | undefined;
}): PreviewViewportSetting {
  const defaults = input.defaults ?? getBrowserDefaults();
  if (defaults.viewport._tag !== "fill") return defaults.viewport;
  const size = input.panelRect
    ? resolveResponsiveBrowserViewportSize(input.panelRect, input.zoomFactor)
    : FALLBACK_RESPONSIVE_VIEWPORT_SIZE;
  return { _tag: "freeform", ...size };
}
