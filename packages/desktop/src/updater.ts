import { findUpdate } from "@gomsoon/protocol";

export const DOWNLOAD_BASE_URL = "https://github.com/gomsoon-org/gomsoon/releases/download";

export type MacUpdateState =
  | { status: "idle" }
  | { status: "downloading"; version: string }
  | { status: "ready"; version: string };

/** The part of electron-updater this module drives. */
export interface UpdaterBackend {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  setFeedURL(options: { provider: "generic"; url: string }): void;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface MacUpdaterDeps {
  currentVersion: string;
  fetchReleases(): Promise<unknown>;
  backend: UpdaterBackend;
  /** Fires once macOS has checked the download's signature and can swap the app. */
  onStaged(listener: () => void): void;
  /** Ends the app's own work, because the install quits the app straight away. */
  beforeInstall(): Promise<void>;
  /** The install did not happen, and the app's work has already been ended. */
  installFailed(): void;
}

export interface MacUpdater {
  state(): MacUpdateState;
  subscribe(listener: (state: MacUpdateState) => void): () => void;
  check(): Promise<void>;
  install(): Promise<void>;
}

export function createMacUpdater(deps: MacUpdaterDeps): MacUpdater {
  const { backend } = deps;
  backend.autoDownload = true;
  backend.autoInstallOnAppQuit = true;
  backend.allowDowngrade = false;

  let state: MacUpdateState = { status: "idle" };
  let checking = false;
  let installing = false;
  const listeners = new Set<(state: MacUpdateState) => void>();

  const setState = (next: MacUpdateState) => {
    if (next.status === state.status) return;
    state = next;
    for (const listener of listeners) listener(state);
  };

  backend.on("error", (error) => {
    console.warn("Update failed:", error.message);
    if (installing) deps.installFailed();
    setState({ status: "idle" });
  });
  deps.onStaged(() => {
    if (state.status === "downloading") setState({ status: "ready", version: state.version });
  });

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async check() {
      if (checking || state.status !== "idle") return;
      checking = true;
      try {
        const update = findUpdate(await deps.fetchReleases(), "mac", deps.currentVersion);
        if (!update) return;
        backend.setFeedURL({ provider: "generic", url: `${DOWNLOAD_BASE_URL}/${update.tag}` });
        setState({ status: "downloading", version: update.version });
        const result = (await backend.checkForUpdates()) as
          | { isUpdateAvailable?: boolean; downloadPromise?: Promise<unknown> | null }
          | null
          | undefined;
        // A failed download is reported through the error event as well.
        result?.downloadPromise?.catch(() => undefined);
        // The library can decline without an error, and no later event would end the download.
        if (result?.isUpdateAvailable === false) setState({ status: "idle" });
      } catch (error) {
        console.warn("Update check failed:", error instanceof Error ? error.message : error);
        setState({ status: "idle" });
      } finally {
        checking = false;
      }
    },
    async install() {
      if (state.status !== "ready" || installing) return;
      installing = true;
      await deps.beforeInstall();
      try {
        backend.quitAndInstall();
      } catch (error) {
        console.warn("Install failed:", error instanceof Error ? error.message : error);
        deps.installFailed();
      }
    },
  };
}
