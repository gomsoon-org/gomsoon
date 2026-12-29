import { hasAndroidPlugin } from "./phone-platform";
import { findUpdate, RELEASES_URL } from "@gomsoon/protocol";
import { App as CapacitorApp } from "@capacitor/app";
import { registerPlugin } from "@capacitor/core";

const CHECK_INTERVAL_MS = 30 * 60 * 1000;

export type AppUpdateFailure = "needs-permission" | "download" | "rejected";

export type AppUpdateState =
  | { status: "none" }
  /** Android: offered, not yet downloaded. */
  | { status: "available"; version: string }
  | { status: "working"; version: string }
  /** Mac: downloaded and checked, installed by restarting. */
  | { status: "ready"; version: string }
  | { status: "failed"; version: string; reason: AppUpdateFailure };

export interface AppUpdates {
  state(): AppUpdateState;
  subscribe(listener: () => void): () => void;
  check(): Promise<void>;
  /** What the user's update button does. */
  apply(): Promise<void>;
}

export interface AndroidUpdateDeps {
  currentVersion(): Promise<string>;
  fetchReleases(): Promise<unknown>;
  install(tag: string): Promise<void>;
}

export interface DesktopUpdateBridge {
  getState(): Promise<unknown>;
  install(): Promise<void>;
  onState(listener: (state: unknown) => void): () => void;
}

function createStore() {
  let state: AppUpdateState = { status: "none" };
  const listeners = new Set<() => void>();
  return {
    state: () => state,
    set(next: AppUpdateState) {
      if (JSON.stringify(next) === JSON.stringify(state)) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function failureFor(error: unknown): AppUpdateFailure {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "needs-permission") return "needs-permission";
  if (code === "download-failed" || code === "wrong-checksum" || code === "no-checksum" || code === "busy") {
    return "download";
  }
  return "rejected";
}

export function createAndroidUpdates(deps: AndroidUpdateDeps): AppUpdates {
  const store = createStore();
  let tag: string | undefined;

  return {
    state: store.state,
    subscribe: store.subscribe,
    async check() {
      try {
        const update = findUpdate(await deps.fetchReleases(), "android", await deps.currentVersion());
        const current = store.state();
        if (current.status === "working") return;
        if (!update) {
          // The release that was offered has been withdrawn.
          tag = undefined;
          store.set({ status: "none" });
          return;
        }
        if (current.status === "failed" && current.version === update.version) return;
        tag = update.tag;
        store.set({ status: "available", version: update.version });
      } catch {
        // Offline or rate limited: the next check tries again.
      }
    },
    async apply() {
      const current = store.state();
      if ((current.status !== "available" && current.status !== "failed") || !tag) return;
      const { version } = current;
      store.set({ status: "working", version });
      try {
        await deps.install(tag);
        store.set({ status: "available", version });
      } catch (error) {
        store.set({ status: "failed", version, reason: failureFor(error) });
      }
    },
  };
}

export function createDesktopUpdates(bridge: DesktopUpdateBridge): AppUpdates {
  const store = createStore();
  const receive = (value: unknown) => {
    const next = value as { status?: unknown; version?: unknown } | undefined;
    store.set(
      next?.status === "ready" && typeof next.version === "string"
        ? { status: "ready", version: next.version }
        : { status: "none" },
    );
  };
  bridge.onState(receive);

  return {
    state: store.state,
    subscribe: store.subscribe,
    async check() {
      receive(await bridge.getState());
    },
    async apply() {
      if (store.state().status === "ready") await bridge.install();
    },
  };
}

/** The words of the update notice, or null when there is nothing to tell. */
export function describeUpdate(
  state: AppUpdateState,
): { title: string; note: string; action: string; busy: boolean } | null {
  if (state.status === "none") return null;
  const { status, version } = state;
  if (status === "ready") {
    return { title: `Version ${version} is ready`, note: "Also installed when you quit.", action: "Restart to update", busy: false };
  }
  const title = `Version ${version} is available`;
  if (status === "available") return { title, note: "Your pairing is kept.", action: "Update", busy: false };
  if (status === "working") return { title, note: "Downloading…", action: "Updating…", busy: true };
  if (state.reason === "needs-permission") {
    return { title, note: "Allow Gomsoon to install apps, then tap Update again.", action: "Update", busy: false };
  }
  const note =
    state.reason === "download" ? "The download failed." : "The download could not be verified, so it was not installed.";
  return { title, note, action: "Try again", busy: false };
}

interface AppUpdatePlugin {
  install(options: { tag: string }): Promise<void>;
}

/** The updater of the app this page runs in, or null in an ordinary browser, which updates itself. */
export function startAppUpdates(): AppUpdates | null {
  const desktop = (globalThis as { gomsoonDesktop?: { update?: DesktopUpdateBridge } }).gomsoonDesktop?.update;
  let updates: AppUpdates;
  if (desktop) {
    updates = createDesktopUpdates(desktop);
  } else if (hasAndroidPlugin("AppUpdate")) {
    const plugin = registerPlugin<AppUpdatePlugin>("AppUpdate");
    updates = createAndroidUpdates({
      currentVersion: async () => (await CapacitorApp.getInfo()).version,
      async fetchReleases() {
        const response = await fetch(RELEASES_URL, { headers: { accept: "application/vnd.github+json" } });
        if (!response.ok) throw new Error(`Release list answered ${response.status}`);
        return response.json();
      },
      install: (tag) => plugin.install({ tag }),
    });
    setInterval(() => void updates.check(), CHECK_INTERVAL_MS);
  } else {
    return null;
  }
  void updates.check().catch(() => undefined);
  return updates;
}
