import { app, autoUpdater, BrowserWindow, ipcMain, net, type IpcMainInvokeEvent } from "electron";
import electronUpdater from "electron-updater";
import { RELEASES_URL } from "@gomsoon/protocol";
import { createMacUpdater, type MacUpdater } from "./updater.js";

const CHECK_INTERVAL_MS = 30 * 60 * 1000;

export interface UpdateWiringOptions {
  /** Origin of the app's own page. Requests from anything else are ignored. */
  appOrigin: string;
  beforeInstall(): Promise<void>;
}

export function startMacUpdates({ appOrigin, beforeInstall }: UpdateWiringOptions): MacUpdater {
  const updater = createMacUpdater({
    currentVersion: app.getVersion(),
    async fetchReleases() {
      const response = await net.fetch(RELEASES_URL, {
        headers: { accept: "application/vnd.github+json" },
        // A connection that dies silently must not block every later check.
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Release list answered ${response.status}`);
      return response.json();
    },
    backend: electronUpdater.autoUpdater,
    onStaged: (listener) => autoUpdater.on("update-downloaded", listener),
    beforeInstall,
    // Starting afresh is the way back once the daemon has been closed for the install.
    installFailed() {
      app.relaunch();
      app.quit();
    },
  });

  const fromApp = (event: IpcMainInvokeEvent) => event.senderFrame?.url.startsWith(`${appOrigin}/`) === true;
  ipcMain.handle("gomsoon:update-state", (event) => (fromApp(event) ? updater.state() : undefined));
  ipcMain.handle("gomsoon:update-install", async (event) => {
    if (fromApp(event)) await updater.install();
  });
  updater.subscribe((state) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("gomsoon:update-state", state);
  });

  void updater.check();
  setInterval(() => void updater.check(), CHECK_INTERVAL_MS).unref();
  return updater;
}
