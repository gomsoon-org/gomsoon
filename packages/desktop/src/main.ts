import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { app, BrowserWindow, dialog, Menu, Notification, powerMonitor, safeStorage, shell } from "electron";
import {
  resolveGomsoonHome,
  sanitizeHostStartupEnv,
  type DesktopBridgeClient,
  type NotificationTarget,
} from "@gomsoon/daemon";
import { linkKind } from "@gomsoon/daemon/dist/shared-projects/invite.js";
import type { SharedUpdate } from "@gomsoon/daemon/dist/shared-projects/wiring.js";
import { APP_DISPLAY_NAME, buildMacMenuTemplate } from "./app-menu.js";
import { ensureDesktopDaemon, stopDaemonGracefully } from "./daemon-manager.js";
import { desktopSettings, serveDesktopSettings, type DesktopSettingsStore } from "./desktop-settings.js";
import { openLocalLink } from "./local-links.js";
import { openOutside } from "./external-links.js";
import { logToFile } from "./log-file.js";
import { loginItemFor, startedAtLogin } from "./login-item.js";
import { systemPermission } from "./notification-permission.js";
import { notificationSound, serveNotificationSound, type NotificationSound } from "./notification-sound.js";
import { macNotificationSender, targetFragment } from "./notifications.js";
import { hydrateGuiProcessPath } from "./path-hydrate.js";
import { attachPowerMonitorReconnect } from "./power-reconnect.js";
import { createQuitLifecycle } from "./quit-lifecycle.js";
import { callShared } from "./team/client.js";
import { startMacUpdates } from "./update-wiring.js";
import type { MacUpdater } from "./updater.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
/** After this long without input, or once the screen is locked, the user is not at the Mac. */
const AWAY_SECONDS = 3 * 60;
const IDLE_POLL_MS = 15_000;

let daemonClient: DesktopBridgeClient | undefined;
let startupController: AbortController | undefined;
let startupPromise: Promise<void> | undefined;
let detachPowerMonitor: (() => void) | undefined;
let stopIdleSync: (() => void) | undefined;
let stopDaemonCloseWatch: (() => void) | undefined;
let mainWindow: BrowserWindow | undefined;
let pendingDeepLinkUrl: string | undefined;
let pendingTargetFragment: string | undefined;
/** A team link holds an invite secret: it goes to the team side only, never into the app's page. */
let pendingTeamLink: string | undefined;
let stopTeamListeners: (() => void) | undefined;
let macUpdater: MacUpdater | undefined;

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
  const plugin = /^gomsoon:\/\/plugin\/([a-z0-9][a-z0-9-]{0,63})$/.exec(rawUrl);
  if (plugin) return setWindowFragment(window, "#plugin=" + plugin[1]);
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
let settingsStore: DesktopSettingsStore | undefined;

function sound(): NotificationSound {
  return (soundPreference ??= notificationSound(join(app.getPath("userData"), "notification-sound.json")));
}

function settings(): DesktopSettingsStore {
  return (settingsStore ??= desktopSettings(join(app.getPath("userData"), "desktop-settings.json")));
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
  if (daemonClient) void createMainWindow(daemonClient.port);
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
  window.webContents.ipc.handle("gomsoon:team", (event, message: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame !== window.webContents.mainFrame || !frame.url.startsWith(`${origin}/`)) return;
    if (!daemonClient) return { ok: false, code: "failed" };
    return callShared(daemonClient.shared, message, chooseSave);
  });
  serveNotificationSound(window.webContents, origin, sound());
  serveDesktopSettings(window.webContents, origin, settings());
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
    if (daemonClient) daemonClient.shared.openLink(url);
    else pendingTeamLink = url;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
    else if (daemonClient) void createMainWindow(daemonClient.port);
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    forwardDeepLinkToWindow(mainWindow, url);
    mainWindow.focus();
  } else {
    pendingDeepLinkUrl = url;
    if (daemonClient) {
      void createMainWindow(daemonClient.port);
    }
  }
});

logToFile(join(resolveGomsoonHome(), "logs"));

async function cleanUpApp({ stopDaemon }: { stopDaemon: boolean }): Promise<void> {
  if (startupController) {
    startupController.abort();
    await startupPromise?.catch(() => undefined);
  }
  stopDaemonCloseWatch?.();
  stopDaemonCloseWatch = undefined;
  stopIdleSync?.();
  stopIdleSync = undefined;
  detachPowerMonitor?.();
  detachPowerMonitor = undefined;
  stopTeamListeners?.();
  stopTeamListeners = undefined;
  const client = daemonClient;
  daemonClient = undefined;
  if (client) {
    if (stopDaemon) {
      await stopDaemonGracefully(client);
    } else {
      client.disconnect();
    }
  }
}

const quitLifecycle = createQuitLifecycle({
  app,
  getKeepRunningAfterQuit: () => settings().get().keepRunningAfterQuit,
  cleanup: cleanUpApp,
});

function restartApp(): void {
  if (macUpdater?.state().status === "ready") {
    void macUpdater.install();
    return;
  }
  quitLifecycle.restart();
}

app.whenReady().then(async () => {
  if (process.platform === "darwin") {
    app.setAboutPanelOptions({ applicationName: APP_DISPLAY_NAME, applicationVersion: app.getVersion() });
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildMacMenuTemplate({
          onRestart: restartApp,
          onQuitAndStopDaemon: () => quitLifecycle.quitAndStopDaemon(),
        }),
      ),
    );
  }
  sanitizeHostStartupEnv(process.env);
  hydrateGuiProcessPath();

  const loginItem = loginItemFor(app);
  const staticDir = resolveWebDistDir();
  const teamResources = app.isPackaged ? join(process.resourcesPath, "team") : join(currentDir, "native", "team");
  const teamCache = join(app.getPath("userData"), app.isPackaged ? "team-images" : "team-images-dev");

  const controller = new AbortController();
  startupController = controller;
  const boot = (async () => {
    daemonClient = await ensureDesktopDaemon({
      homeDir: resolveGomsoonHome(),
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      staticDir,
      teamResources,
      teamCache,
      teamFolder: join(app.getPath("userData"), "team-keys"),
      teamStorage: safeStorage,
      signal: controller.signal,
      handlers: {
        sendNotification: (notification) => notifications().send(notification),
        readLoginItem: () => loginItem?.read(),
        writeLoginItem: (openAtLogin) => {
          if (!loginItem) return undefined;
          loginItem.write(openAtLogin);
          return loginItem.read();
        },
      },
    });
  })();
  startupPromise = boot;
  try {
    await boot;
  } catch (error) {
    if (controller.signal.aborted) return;
    // Such as another daemon on the same data folder, or its port being taken.
    const reason = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox("Gomsoon could not start", reason);
    app.exit(1);
    return;
  } finally {
    if (startupController === controller) {
      startupController = undefined;
      startupPromise = undefined;
    }
  }

  if (!daemonClient) return;
  const { shared } = daemonClient;
  const appOrigin = new URL(process.env["GOMSOON_WEB_DEV_URL"] || `http://127.0.0.1:${daemonClient.port}`).origin;
  const stopUpdates = shared.onUpdate((update) => tellPage(appOrigin, update));
  const stopNotifications = shared.onNotify(notifyTeam);
  stopTeamListeners = () => {
    stopUpdates();
    stopNotifications();
  };
  stopDaemonCloseWatch = daemonClient.onClose(() => {
    stopTeamListeners?.();
    stopTeamListeners = undefined;
    daemonClient = undefined;
  });
  if (pendingTeamLink) shared.openLink(pendingTeamLink);

  const syncActive = () => {
    const active = powerMonitor.getSystemIdleState(AWAY_SECONDS) === "active";
    void daemonClient?.setUserActive(active).catch(() => undefined);
  };
  syncActive();
  const idleTimer = setInterval(syncActive, IDLE_POLL_MS);
  idleTimer.unref();
  const onLeave = () => {
    void daemonClient?.setUserActive(false).catch(() => undefined);
    void daemonClient?.userLeftMac().catch(() => undefined);
  };
  powerMonitor.on("lock-screen", onLeave);
  powerMonitor.on("suspend", onLeave);
  stopIdleSync = () => {
    clearInterval(idleTimer);
    powerMonitor.off?.("lock-screen", onLeave);
    powerMonitor.off?.("suspend", onLeave);
  };

  detachPowerMonitor = attachPowerMonitorReconnect(
    powerMonitor,
    {
      reconnectRelayNow: () => {
        syncActive();
        void daemonClient?.reconnectRelayNow().catch(() => undefined);
      },
    },
    { onWake: () => daemonClient?.shared.wake() },
  );

  // Only a packaged build has a version and a signature that a release can replace.
  if (app.isPackaged) {
    macUpdater = startMacUpdates({
      appOrigin: `http://127.0.0.1:${daemonClient.port}`,
      beforeInstall: () => quitLifecycle.prepareForUpdateInstall(),
    });
  }
  // Started at login, the app only runs schedules until someone opens it or follows a link.
  if (!startedAtLogin(app) || pendingDeepLinkUrl || pendingTargetFragment || pendingTeamLink) {
    pendingTeamLink = undefined;
    await createMainWindow(daemonClient.port);
  }

  app.on("activate", () => {
    if (!mainWindow && daemonClient) {
      void createMainWindow(daemonClient.port);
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

app.on("before-quit", (event) => quitLifecycle.handleBeforeQuit(event));
