import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, Notification, powerMonitor, shell } from "electron";
import { resolveGomsoonHome, startDaemon, type NotificationTarget, type RunningDaemon } from "@gomsoon/daemon";
import { openLocalLink } from "./local-links.js";
import { openOutside } from "./external-links.js";
import { logToFile } from "./log-file.js";
import { loginItemFor, startedAtLogin } from "./login-item.js";
import { systemPermission } from "./notification-permission.js";
import { macNotificationSender, targetFragment } from "./notifications.js";
import { hydrateGuiProcessPath } from "./path-hydrate.js";
import { attachPowerMonitorReconnect } from "./power-reconnect.js";
import { startMacUpdates } from "./update-wiring.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
/** After this long without input, or once the screen is locked, the user is not at the Mac. */
const AWAY_SECONDS = 3 * 60;
let runningDaemon: RunningDaemon | undefined;
let detachPowerMonitor: (() => void) | undefined;
let mainWindow: BrowserWindow | undefined;
let pendingDeepLinkUrl: string | undefined;
let pendingTargetFragment: string | undefined;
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
  setWindowFragment(window, fragment);
}

function setWindowFragment(window: BrowserWindow, fragment: string): void {
  void window.webContents
    .executeJavaScript(`window.location.hash = ${JSON.stringify(fragment)};`)
    .catch(() => {
      // ignore if window is closing
    });
}

/** Brings the app forward, on what the notification was about if it names something. */
function openTarget(target: NotificationTarget | undefined): void {
  const fragment = target && targetFragment(target);
  app.focus({ steal: true });
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (fragment) setWindowFragment(mainWindow, fragment);
    return;
  }
  pendingTargetFragment = fragment;
  if (runningDaemon) void createMainWindow(runningDaemon.port);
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
      preload: join(currentDir, "preload.cjs"),
    },
  });
  mainWindow = window;
  window.webContents.setWindowOpenHandler((details) => openOutside(details, (url) => shell.openExternal(url)));
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
  });

  const devUrl = process.env["GOMSOON_WEB_DEV_URL"];
  const page = devUrl || `http://127.0.0.1:${daemonPort}/`;
  const origin = new URL(page).origin;
  window.webContents.ipc.on("gomsoon:local-link", (event, path: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame !== window.webContents.mainFrame || new URL(frame.url).origin !== origin) return;
    void openLocalLink(path, shell).catch((error: unknown) => {
      if (!window.isDestroyed()) {
        void dialog.showMessageBox(window, { type: "error", message: "Cannot open local link", detail: String(error) });
      }
    });
  });
  await window.loadURL(page);

  if (pendingDeepLinkUrl) {
    const url = pendingDeepLinkUrl;
    pendingDeepLinkUrl = undefined;
    forwardDeepLinkToWindow(window, url);
  }
  if (pendingTargetFragment) {
    const fragment = pendingTargetFragment;
    pendingTargetFragment = undefined;
    setWindowFragment(window, fragment);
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

logToFile(join(resolveGomsoonHome(), "logs"));

app.whenReady().then(async () => {
  hydrateGuiProcessPath();
  const staticDir = resolveWebDistDir();
  try {
    runningDaemon = await startDaemon({
      staticDir,
      // What plugins' version requirements are checked against.
      appVersion: app.getVersion(),
      loginItem: loginItemFor(app),
      notificationSender: macNotificationSender({
        isSupported: () => Notification.isSupported(),
        permission: systemPermission(),
        create: (content) => new Notification(content),
        open: openTarget,
      }),
      userIsHere: () => powerMonitor.getSystemIdleState(AWAY_SECONDS) === "active",
    });
  } catch (error) {
    // Such as another daemon on the same data folder, or its port being taken.
    const reason = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox("Gomsoon could not start", reason);
    app.quit();
    return;
  }
  detachPowerMonitor = attachPowerMonitorReconnect(powerMonitor, runningDaemon);
  powerMonitor.on("lock-screen", () => runningDaemon?.userLeftMac());
  powerMonitor.on("suspend", () => runningDaemon?.userLeftMac());
  // Only a packaged build has a version and a signature that a release can replace.
  if (app.isPackaged) {
    startMacUpdates({ appOrigin: `http://127.0.0.1:${runningDaemon.port}`, beforeInstall: shutDownDaemon });
  }
  // Started at login, the app only runs schedules until someone opens it or follows a link.
  if (!startedAtLogin(app) || pendingDeepLinkUrl || pendingTargetFragment) {
    await createMainWindow(runningDaemon.port);
  }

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

async function shutDownDaemon(): Promise<void> {
  detachPowerMonitor?.();
  detachPowerMonitor = undefined;
  const daemon = runningDaemon;
  if (daemon) {
    await Promise.race([
      daemon.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        timer.unref();
      }),
    ]);
  }
  runningDaemon = undefined;
  cleanupDone = true;
}

app.on("before-quit", (event) => {
  if (cleanupDone || !runningDaemon) return;
  // Always prevent immediate quit while daemon teardown is still running (even on repeated Cmd+Q).
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void shutDownDaemon().finally(() => app.quit());
});
