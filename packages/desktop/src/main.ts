import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, powerMonitor, safeStorage, shell } from "electron";
import { resolveGomsoonHome, startDaemon, type NotificationTarget, type RunningDaemon } from "@gomsoon/daemon";
import { configureGuestRuntime } from "@gomsoon/daemon/dist/team/guest.js";
import { APP_DISPLAY_NAME, buildMacMenuTemplate } from "./app-menu.js";
import { openLocalLink } from "./local-links.js";
import { openOutside } from "./external-links.js";
import { logToFile } from "./log-file.js";
import { loginItemFor, startedAtLogin } from "./login-item.js";
import { systemPermission } from "./notification-permission.js";
import { notificationSound, serveNotificationSound, type NotificationSound } from "./notification-sound.js";
import { macNotificationSender, targetFragment } from "./notifications.js";
import { hydrateGuiProcessPath } from "./path-hydrate.js";
import { attachPowerMonitorReconnect } from "./power-reconnect.js";
import { linkKind } from "./team/invite.js";
import { peerWindow } from "./team/peer-window.js";
import { startShared, type Shared, type SharedUpdate } from "./team/wiring.js";
import { startMacUpdates } from "./update-wiring.js";
import type { MacUpdater } from "./updater.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
/** After this long without input, or once the screen is locked, the user is not at the Mac. */
const AWAY_SECONDS = 3 * 60;
let runningDaemon: RunningDaemon | undefined;
let detachPowerMonitor: (() => void) | undefined;
let mainWindow: BrowserWindow | undefined;
let pendingDeepLinkUrl: string | undefined;
let pendingTargetFragment: string | undefined;
/** A team link holds an invite secret: it goes to the team side only, never into the app's page. */
let pendingTeamLink: string | undefined;
let shared: Shared | undefined;
let macUpdater: MacUpdater | undefined;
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

let sender: ReturnType<typeof macNotificationSender> | undefined;
let soundPreference: NotificationSound | undefined;

function sound(): NotificationSound {
  return (soundPreference ??= notificationSound(join(app.getPath("userData"), "notification-sound.json")));
}

/** One way to the system's notifications, so that what it allows counts for all of them. */
function notifications(): ReturnType<typeof macNotificationSender> {
  return (sender ??= macNotificationSender({
    isSupported: () => Notification.isSupported(),
    permission: systemPermission(),
    sound: () => sound().enabled(),
    create: (content) => new Notification(content),
    open: openTarget,
  }));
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
  window.webContents.ipc.handle("gomsoon:pick-folder", async (event) => {
    const frame = event.senderFrame;
    if (!frame || frame !== window.webContents.mainFrame || new URL(frame.url).origin !== origin) return null;
    const result = await dialog.showOpenDialog(window, { properties: ["openDirectory"] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  serveNotificationSound(window.webContents, origin, sound());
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
  if (linkKind(url) === "team") {
    if (shared) shared.openLink(url);
    else pendingTeamLink = url;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
    else if (runningDaemon) void createMainWindow(runningDaemon.port);
    return;
  }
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
  if (process.platform === "darwin") {
    app.setAboutPanelOptions({ applicationName: APP_DISPLAY_NAME, applicationVersion: app.getVersion() });
    Menu.setApplicationMenu(Menu.buildFromTemplate(buildMacMenuTemplate({ onRestart: restartApp })));
  }
  hydrateGuiProcessPath();
  configureGuestRuntime({
    resources: app.isPackaged ? join(process.resourcesPath, "team") : join(currentDir, "native", "team"),
    cache: join(app.getPath("userData"), app.isPackaged ? "team-images" : "team-images-dev"),
    packaged: app.isPackaged,
  });
  const staticDir = resolveWebDistDir();
  try {
    runningDaemon = await startDaemon({
      staticDir,
      // What plugins' version requirements are checked against.
      appVersion: app.getVersion(),
      loginItem: loginItemFor(app),
      notificationSender: notifications(),
      userIsHere: () => powerMonitor.getSystemIdleState(AWAY_SECONDS) === "active",
    });
  } catch (error) {
    // Such as another daemon on the same data folder, or its port being taken.
    const reason = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox("Gomsoon could not start", reason);
    app.quit();
    return;
  }
  startTeamSide(runningDaemon);
  detachPowerMonitor = attachPowerMonitorReconnect(powerMonitor, runningDaemon, {
    onWake: () => shared?.wake(),
  });
  powerMonitor.on("lock-screen", () => runningDaemon?.userLeftMac());
  powerMonitor.on("suspend", () => runningDaemon?.userLeftMac());
  // Only a packaged build has a version and a signature that a release can replace.
  if (app.isPackaged) {
    macUpdater = startMacUpdates({ appOrigin: `http://127.0.0.1:${runningDaemon.port}`, beforeInstall: shutDownDaemon });
  }
  // Started at login, the app only runs schedules until someone opens it or follows a link.
  if (!startedAtLogin(app) || pendingDeepLinkUrl || pendingTargetFragment || pendingTeamLink) {
    pendingTeamLink = undefined;
    await createMainWindow(runningDaemon.port);
  }

  app.on("activate", () => {
    // The hidden team window does not count: only the app's own window is one to come back to.
    if (!mainWindow && runningDaemon) {
      void createMainWindow(runningDaemon.port);
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

/** Only the app's own page is told: not another window, and nothing it was led to. */
function tellPage(appOrigin: string, update: SharedUpdate): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const page = mainWindow.webContents;
  if (page.getURL().startsWith(`${appOrigin}/`)) page.send("gomsoon:team-update", update);
}

function notifyTeam(title: string, body: string): void {
  void notifications().send({ id: randomUUID(), kind: "agent_message", title, body });
}

async function chooseSave(name: string): Promise<string | undefined> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, { defaultPath: name });
  return canceled ? undefined : filePath || undefined;
}

/** Off unless a setup server is configured. Whatever fails here leaves the rest of the app as it was. */
function startTeamSide(daemon: RunningDaemon): void {
  try {
    const appOrigin = new URL(process.env["GOMSOON_WEB_DEV_URL"] || `http://127.0.0.1:${daemon.port}`).origin;
    shared = startShared({
      env: process.env,
      folder: join(app.getPath("userData"), "team-keys"),
      vault: safeStorage,
      engine: peerWindow(),
      daemon: daemon.team,
      tell: (update) => tellPage(appOrigin, update),
      notify: notifyTeam,
      chooseSave,
    });
    // Over this window alone: neither the daemon's HTTP API nor a paired phone reaches it.
    ipcMain.handle("gomsoon:team", (event, message: unknown) =>
      event.senderFrame?.url.startsWith(`${appOrigin}/`) === true ? shared?.handle(message) : undefined);
    if (pendingTeamLink) shared.openLink(pendingTeamLink);
  } catch {
    console.warn("Team connections are unavailable");
  }
}

async function shutDownDaemon(): Promise<void> {
  detachPowerMonitor?.();
  detachPowerMonitor = undefined;
  shared?.close();
  shared = undefined;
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

function restartApp(): void {
  if (quitting) return;
  quitting = true;
  if (macUpdater?.state().status === "ready") {
    void macUpdater.install();
    return;
  }
  void shutDownDaemon().finally(() => {
    app.relaunch();
    app.quit();
  });
}

app.on("before-quit", (event) => {
  if (cleanupDone || !runningDaemon) return;
  // Always prevent immediate quit while daemon teardown is still running (even on repeated Cmd+Q).
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void shutDownDaemon().finally(() => app.quit());
});
