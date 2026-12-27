/** Desktop-only preferences persisted in the app's userData folder. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { IpcMainInvokeEvent, WebContents } from "electron";

export interface DesktopSettingsData {
  keepRunningAfterQuit: boolean;
}

export interface DesktopSettingsStore {
  get(): DesktopSettingsData;
  set(patch: Partial<DesktopSettingsData>): DesktopSettingsData;
}

const DEFAULT_SETTINGS: DesktopSettingsData = {
  keepRunningAfterQuit: false,
};

function loadSettings(file: string): DesktopSettingsData {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DesktopSettingsData> | null;
    return {
      keepRunningAfterQuit: raw?.keepRunningAfterQuit === true,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function desktopSettings(file: string): DesktopSettingsStore {
  let current = loadSettings(file);
  return {
    get: () => ({ ...current }),
    set(patch) {
      const next: DesktopSettingsData = {
        keepRunningAfterQuit:
          patch.keepRunningAfterQuit !== undefined ? patch.keepRunningAfterQuit : current.keepRunningAfterQuit,
      };
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.tmp.${process.pid}`;
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      renameSync(temp, file);
      current = next;
      return { ...current };
    },
  };
}

/** Lets the app's own page, in its main frame alone, read and change desktop preferences. */
export function serveDesktopSettings(
  contents: Pick<WebContents, "ipc" | "mainFrame">,
  appOrigin: string,
  store: DesktopSettingsStore,
): void {
  const check = ({ senderFrame }: IpcMainInvokeEvent) => {
    if (!senderFrame || senderFrame !== contents.mainFrame || new URL(senderFrame.url).origin !== appOrigin) {
      throw new Error("Not the app's page");
    }
  };
  contents.ipc.handle("gomsoon:desktop-settings-get", (event) => {
    check(event);
    return store.get();
  });
  contents.ipc.handle("gomsoon:desktop-settings-set", (event, patch: unknown) => {
    check(event);
    if (typeof patch !== "object" || patch === null) {
      throw new Error("Expected desktop settings object");
    }
    const record = patch as Record<string, unknown>;
    if (record["keepRunningAfterQuit"] !== undefined && typeof record["keepRunningAfterQuit"] !== "boolean") {
      throw new Error("Expected boolean keepRunningAfterQuit");
    }
    return store.set({
      ...(record["keepRunningAfterQuit"] !== undefined
        ? { keepRunningAfterQuit: record["keepRunningAfterQuit"] }
        : {}),
    });
  });
}
