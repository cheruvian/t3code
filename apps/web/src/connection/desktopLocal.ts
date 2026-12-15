import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import { PRIMARY_LOCAL_ENVIRONMENT_ID, type DesktopEnvironmentBootstrap } from "@t3tools/contracts";

const DESKTOP_LOCAL_CONNECTION_ID_PREFIX = "local:";

export function desktopLocalConnectionId(backendId: string): string {
  return `${DESKTOP_LOCAL_CONNECTION_ID_PREFIX}${backendId}`;
}

export function isDesktopLocalConnectionTarget(
  target: ConnectionTarget,
): target is Extract<ConnectionTarget, { readonly _tag: "BearerConnectionTarget" }> {
  return (
    target._tag === "BearerConnectionTarget" &&
    target.connectionId.startsWith(DESKTOP_LOCAL_CONNECTION_ID_PREFIX)
  );
}

export function desktopLocalBackendId(target: ConnectionTarget): string | null {
  return isDesktopLocalConnectionTarget(target)
    ? target.connectionId.slice(DESKTOP_LOCAL_CONNECTION_ID_PREFIX.length)
    : null;
}

export type DesktopBootstrapsRead =
  | {
      readonly _tag: "Success";
      readonly primary: DesktopEnvironmentBootstrap | null;
      readonly secondaries: ReadonlyArray<DesktopEnvironmentBootstrap>;
    }
  | {
      readonly _tag: "Failure";
      readonly cause: unknown;
    };

export interface DesktopSecondaryBootstrapsReader {
  readonly refresh: () => Promise<DesktopBootstrapsRead>;
  readonly readSnapshot: () => ReadonlyArray<DesktopEnvironmentBootstrap>;
  readonly readAllSnapshot: () => ReadonlyArray<DesktopEnvironmentBootstrap>;
}

/** Empty reads clear the snapshot; failed reads retain platform registrations. */
export function createDesktopSecondaryBootstrapsReader(
  resolveBridge: () =>
    | {
        getLocalEnvironmentBootstraps: () =>
          | ReadonlyArray<DesktopEnvironmentBootstrap>
          | Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>;
      }
    | undefined,
): DesktopSecondaryBootstrapsReader {
  let snapshot: ReadonlyArray<DesktopEnvironmentBootstrap> = [];

  let allBootstraps: ReadonlyArray<DesktopEnvironmentBootstrap> = [];

  const refresh = async (): Promise<DesktopBootstrapsRead> => {
    const bridge = resolveBridge();
    if (bridge === undefined) {
      allBootstraps = [];
      if (snapshot.length > 0) snapshot = [];
      return { _tag: "Success", primary: null, secondaries: snapshot };
    }
    try {
      allBootstraps = await bridge.getLocalEnvironmentBootstraps();
      const primary = allBootstraps.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID) ?? null;
      const next = allBootstraps.filter((entry) => entry.id !== PRIMARY_LOCAL_ENVIRONMENT_ID);
      if (
        next.length !== snapshot.length ||
        next.some((entry, index) => {
          const previous = snapshot[index];
          return (
            previous === undefined ||
            entry.id !== previous.id ||
            entry.label !== previous.label ||
            entry.runningDistro !== previous.runningDistro ||
            entry.httpBaseUrl !== previous.httpBaseUrl ||
            entry.wsBaseUrl !== previous.wsBaseUrl ||
            entry.bootstrapToken !== previous.bootstrapToken
          );
        })
      ) {
        snapshot = next;
      }
      return { _tag: "Success", primary, secondaries: snapshot };
    } catch (cause) {
      return { _tag: "Failure", cause };
    }
  };

  return {
    refresh,
    readSnapshot: () => snapshot,
    readAllSnapshot: () => allBootstraps,
  };
}

const desktopSecondaryBootstrapsReader = createDesktopSecondaryBootstrapsReader(
  () => window.desktopBridge,
);

/** Read the topology while preserving failures for platform cache policy. */
export function refreshDesktopSecondaryBootstraps(): Promise<DesktopBootstrapsRead> {
  return desktopSecondaryBootstrapsReader.refresh();
}

/** Read the latest successful topology snapshot for renderer consumers. */
export function readDesktopSecondaryBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return desktopSecondaryBootstrapsReader.readSnapshot();
}

export function readDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return desktopSecondaryBootstrapsReader.readAllSnapshot();
}
