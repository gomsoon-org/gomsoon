import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { app, BrowserWindow, dialog, Menu, Notification, powerMonitor, safeStorage, session, shell } from "electron";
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
import { openLocalLink, revealLocalLink } from "./local-links.js";
import { openOutside } from "./external-links.js";
import { logToFile } from "./log-file.js";
import { loginItemFor, startedAtLogin } from "./login-item.js";
import { systemPermission } from "./notification-permission.js";
import { notificationSound, serveNotificationSound, type NotificationSound } from "./notification-sound.js";
import type { TeamApprovalTarget } from "@gomsoon/protocol";
import { notificationWindow, macNotificationSender, targetFragment } from "./notifications.js";
import { hydrateGuiProcessPath } from "./path-hydrate.js";
import { attachPowerMonitorReconnect } from "./power-reconnect.js";
import { createQuitLifecycle } from "./quit-lifecycle.js";
import { callShared } from "./team/client.js";
import { prepareWebSession, serveWebTabs, WEB_PARTITION } from "./web-tabs.js";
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
let localWindow: BrowserWindow | undefined;
let opening = Promise.resolve();
const loading = new WeakMap<BrowserWindow, Promise<void>>();

async function withinDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Window unavailable")), 10_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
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

function openTarget(target?: NotificationTarget, approval?: TeamApprovalTarget, computer?: {key:string;chat?:string}): void {
  // Serialize taps so a slower first window load cannot replace a later selection.
  opening = opening.then(async () => {
    if (!daemonClient && startupPromise) await withinDeadline(startupPromise);
    if (!daemonClient) return;
    const port = daemonClient.port;
    const origin = new URL(process.env["GOMSOON_WEB_DEV_URL"] || `http://127.0.0.1:${port}/`).origin;
    const remote = async (win: BrowserWindow) => {
      if (win.isDestroyed() || !win.webContents.getURL().startsWith(origin + "/")) return true;
      return withinDeadline<boolean>(
        win.webContents.executeJavaScript("Boolean(localStorage.getItem('gomsoon.remoteHost.v1'))"),
      ).catch(() => true);
    };
    const local = async () => {
      const existing = localWindow;
      if (existing && !(await remote(existing))) return existing;
      return withinDeadline(createAppWindow(port, "local"));
    };
    const fragment = target && targetFragment(target);
    const choose = async () => {
      const main = mainWindow ?? await withinDeadline(createAppWindow(port));
      const ready = loading.get(main);
      if (ready) await withinDeadline(ready);
      return fragment || approval ? notificationWindow(main, remote, local) : main;
    };
    // A window may close or fail to load between the tap and delivery.
    const window = await choose().catch(local);
    if (window.isDestroyed() || !window.webContents.getURL().startsWith(origin + "/")) return;
    app.focus({ steal: true });
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (computer) window.webContents.send("gomsoon:open-remote", computer);
    else if (approval) window.webContents.send("gomsoon:review", approval);
    else if (fragment) setWindowFragment(window, fragment);
  }).catch(() => console.warn("Could not open the notification target"));
}

async function createAppWindow(daemonPort: number, role: "primary" | "local" = "primary"): Promise<BrowserWindow> {
  const local = role === "local";
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: "Gomsoon",
    webPreferences: {
      // A separate in-memory partition cannot inherit or overwrite the remote pairing.
      ...(local ? { partition: "notification-" + randomUUID() } : {}),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      preload: join(currentDir, "preload.cjs"),
    },
  });
  if (local) localWindow = window;
  else mainWindow = window;
  window.webContents.setWindowOpenHandler((details) => openOutside(details, (url) => shell.openExternal(url)));
  serveWebTabs(window.webContents, (url) => shell.openExternal(url));
  window.on("closed", () => {
    if (localWindow === window) localWindow = undefined;
    if (mainWindow === window) mainWindow = undefined;
  });

  const devUrl = process.env["GOMSOON_WEB_DEV_URL"];
  const page = devUrl || `http://127.0.0.1:${daemonPort}/`;
  const origin = new URL(page).origin;
  for (const [channel, follow] of [["gomsoon:local-link", openLocalLink], ["gomsoon:reveal-link", revealLocalLink]] as const) {
    window.webContents.ipc.on(channel, (event, path: unknown) => {
      const frame = event.senderFrame;
      if (!frame || frame !== window.webContents.mainFrame || new URL(frame.url).origin !== origin) return;
      void follow(path, shell).catch((error: unknown) => {
        if (!window.isDestroyed()) {
          void dialog.showMessageBox(window, { type: "error", message: "Cannot open local link", detail: String(error) });
        }
      });
    });
  }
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
  window.webContents.ipc.handle("gomsoon:remote-alert", (event, payload:unknown) => {
    const frame=event.senderFrame;
    if(!frame || frame!==window.webContents.mainFrame || new URL(frame.url).origin!==origin) return;
    if(!payload || typeof payload!=="object") return;
    const {key,name,chat,count}=payload as Record<string,unknown>;
    if(typeof key!=="string" || !/^sha256:[0-9a-f]{64}$/.test(key) || typeof name!=="string") return;
    if(chat!==undefined && (typeof chat!=="string" || !chat || chat.length>256)) return;
    if(!chat && (typeof count!=="number" || !Number.isSafeInteger(count) || count<1)) return;
    const title="Gomsoon · "+name.replace(/[\r\n]/g," ").slice(0,100);
    const body=chat ? "Approval requested" : String(count)+(count===1?" task":" tasks")+" finished while disconnected";
    return notifications().send({id:randomUUID(),kind:chat?"permission":"finished",title,body},
      undefined,()=>openTarget(undefined,undefined,{key,chat}));
  });
  serveNotificationSound(window.webContents, origin, sound());
  serveDesktopSettings(window.webContents, origin, settings());
  const ready = window.loadURL(page);
  loading.set(window, ready);
  try {
    await ready;
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  } finally {
    loading.delete(window);
  }

  if (!local && pendingDeepLinkUrl) {
    const url = pendingDeepLinkUrl;
    pendingDeepLinkUrl = undefined;
    forwardDeepLinkToWindow(window, url);
  }
  return window;
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  if (linkKind(url) === "team") {
    if (daemonClient) daemonClient.shared.openLink(url);
    else pendingTeamLink = url;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
    else if (daemonClient) void createAppWindow(daemonClient.port);
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    forwardDeepLinkToWindow(mainWindow, url);
    mainWindow.focus();
  } else {
    pendingDeepLinkUrl = url;
    if (daemonClient) {
      void createAppWindow(daemonClient.port);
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
  prepareWebSession(session.fromPartition(WEB_PARTITION));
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
        sendNotification: (notification, opened) => notifications().send(notification, opened),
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
  app.on("activate", () => {
    if (!mainWindow && daemonClient) {
      void createAppWindow(daemonClient.port);
    }
  });
  // Started at login, the app only runs schedules until someone opens it or follows a link.
  if (!startedAtLogin(app) || pendingDeepLinkUrl || pendingTeamLink) {
    pendingTeamLink = undefined;
    if (!mainWindow) await createAppWindow(daemonClient.port).catch(() => console.warn("Could not load the main window"));
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

/** Only the app's own page is told: not another window, and nothing it was led to. */
function tellPage(appOrigin: string, update: SharedUpdate): void {
  for (const window of [mainWindow, localWindow]) {
    if (!window || window.isDestroyed() || (window === localWindow && update.type === "invitation")) continue;
    const page = window.webContents;
    if (page.getURL().startsWith(`${appOrigin}/`)) page.send("gomsoon:team-update", update);
  }
}

function notifyTeam(title: string, body: string, target?: TeamApprovalTarget): void {
  void notifications().send({ id: randomUUID(), kind: "agent_message", title, body }, undefined,
    target ? () => openTarget(undefined, target) : undefined);
}

async function chooseSave(name: string): Promise<string | undefined> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, { defaultPath: name });
  return canceled ? undefined : filePath || undefined;
}

app.on("before-quit", (event) => quitLifecycle.handleBeforeQuit(event));
