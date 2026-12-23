import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, powerMonitor } from "electron";
import { startDaemon, type RunningDaemon } from "@gomsoon/daemon";
import { hydrateGuiProcessPath } from "./path-hydrate.js";
import { attachPowerMonitorReconnect } from "./power-reconnect.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
let runningDaemon: RunningDaemon | undefined;
let detachPowerMonitor: (() => void) | undefined;
let mainWindow: BrowserWindow | undefined;
let pendingDeepLinkUrl: string | undefined;
let quitting = false;
let cleanupDone = false;

function resolveWebDistDir(): string | undefined {
  const packagedDir = join(process.resourcesPath, "web-dist");
  if (existsSync(join(packagedDir, "index.html"))) {
    return packagedDir;
  }
  const workspaceDir = join(currentDir, "../../web/dist");
  if (existsSync(join(workspaceDir, "index.html"))) {
    return workspaceDir;
  }
  return undefined;
}

function forwardDeepLinkToWindow(window: BrowserWindow, rawUrl: string): void {
  const hashIdx = rawUrl.indexOf("#offer=");
  if (hashIdx < 0) return;
  const fragment = rawUrl.slice(hashIdx);
  // Only pass validated base64url offer fragment characters to the renderer hash
  if (!/^#offer=[A-Za-z0-9_-]+$/.test(fragment)) return;
  void window.webContents
    .executeJavaScript(`window.location.hash = ${JSON.stringify(fragment)};`)
    .catch(() => {
      // ignore if window is closing
    });
}

async function createMainWindow(daemonPort: number): Promise<void> {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: "Gomsoon",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
  });

  const devUrl = process.env["GOMSOON_WEB_DEV_URL"];
  if (devUrl) {
    await window.loadURL(devUrl);
  } else {
    await window.loadURL(`http://127.0.0.1:${daemonPort}/`);
  }

  if (pendingDeepLinkUrl) {
    const url = pendingDeepLinkUrl;
    pendingDeepLinkUrl = undefined;
    forwardDeepLinkToWindow(window, url);
  }
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  if (mainWindow && !mainWindow.isDestroyed()) {
    forwardDeepLinkToWindow(mainWindow, url);
    mainWindow.focus();
  } else {
    pendingDeepLinkUrl = url;
    if (runningDaemon) {
      void createMainWindow(runningDaemon.port);
    }
  }
});

app.whenReady().then(async () => {
  hydrateGuiProcessPath();
  const staticDir = resolveWebDistDir();
  runningDaemon = await startDaemon({ staticDir });
  detachPowerMonitor = attachPowerMonitorReconnect(powerMonitor, runningDaemon);
  await createMainWindow(runningDaemon.port);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && runningDaemon) {
      void createMainWindow(runningDaemon.port);
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  if (cleanupDone || !runningDaemon) return;
  // Always prevent immediate quit while daemon teardown is still running (even on repeated Cmd+Q).
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  detachPowerMonitor?.();
  detachPowerMonitor = undefined;
  const daemon = runningDaemon;
  void Promise.race([
    daemon.close().catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000);
      timer.unref();
    }),
  ]).finally(() => {
    runningDaemon = undefined;
    cleanupDone = true;
    app.quit();
  });
});
