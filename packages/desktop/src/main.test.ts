/**
 * How the app hands team links and wake-ups to the team side. Electron, the
 * daemon and the team side are stand-ins: nothing is registered with the system,
 * and nothing of this computer's is read or written.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { formatTeamLink } from "./team/invite.js";

const userData = "/Users/dev/app-data";
const teamLink = formatTeamLink({
  route: `rt-${"a".repeat(52)}`, share: "share-1", host: "0".repeat(64), invite: "invite-1", secret: "s".repeat(43),
});
const pairingLink = "gomsoon://pair#offer=abc";

beforeEach(() => {
  Object.defineProperty(process, "resourcesPath", { value: "/Users/dev/resources", configurable: true });
  vi.stubEnv("GOMSOON_WEB_DEV_URL", "");
});
afterEach(() => {
  Reflect.deleteProperty(process, "resourcesPath");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

interface Launch {
  permission?: "allowed" | "denied";
  atLogin?: boolean;
  /** What starting the team side does; by default there is one. */
  team?: "off" | "throws" | "cannot host";
  /** Where the app keeps its own files; nothing is there unless a test says where. */
  userData?: string;
  isPackaged?: boolean;
  updateReady?: boolean;
}

/** Loads the app's entry point afresh. It does nothing more until `ready` is called. */
async function launch(options: Launch = {}) {
  vi.resetModules();
  const windows: Window[] = [];
  let becomeReady!: () => void;
  const ready = new Promise<void>((resolve) => { becomeReady = resolve; });

  // No way to register a protocol handler: trying to would fail the test.
  const app = Object.assign(new EventEmitter(), {
    isPackaged: !!options.isPackaged,
    whenReady: () => ready,
    getPath: () => options.userData ?? userData,
    getVersion: () => "0.0.0",
    setAboutPanelOptions: vi.fn(),
    focus: vi.fn(),
    relaunch: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn(),
  });
  let menuTemplate: MenuItemConstructorOptions[] | undefined;
  const Menu = {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
      menuTemplate = template;
      return { template };
    }),
    setApplicationMenu: vi.fn(),
  };
  class Window extends EventEmitter {
    /** The hidden team window is one of these too, and always open. */
    static getAllWindows = () => [{}, ...windows];
    readonly loaded: string[] = [];
    /** Everything the app ran in the page. */
    readonly scripts: string[] = [];
    /** Everything the app told the page. */
    readonly sent: unknown[][] = [];
    readonly focus = vi.fn();
    readonly webContents = {
      ipc: Object.assign(new EventEmitter(), {
        handle: (channel: string, handler: (event: unknown) => unknown) => void handlers.set(channel, handler),
      }),
      mainFrame: { url: "http://127.0.0.1:4100/" },
      setWindowOpenHandler: () => {},
      executeJavaScript: async (script: string) => void this.scripts.push(script),
      getURL: () => this.loaded.at(-1) ?? "",
      send: (...message: unknown[]) => void this.sent.push(message),
    };
    constructor() {
      super();
      windows.push(this);
    }
    async loadURL(url: string) { this.loaded.push(url); }
    isDestroyed() { return false; }
    close() { this.emit("closed"); }
  }
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" });
  const safeStorage = {};
  const stopServing = vi.fn();
  const claim = { body: { invite: "invite-1", device: "device-1", name: "Sam", code: "123456" } };
  const sharing = {
    serve: vi.fn(() => stopServing),
    connectOwner: () => expect.unreachable(),
    owner: { shares: () => [], claims: async () => [claim], onDestination: () => () => {} },
  };
  const daemon = {
    info: { pid: 4242, host: "127.0.0.1", port: 4100, appVersion: "0.0.0", managedByDesktop: true, desktopSocket: "/tmp/d.sock", startedAt: "2026-12-28T00:00:00.000Z" },
    host: "127.0.0.1",
    port: 4100,
    team: sharing,
    reconnectRelayNow: vi.fn(async () => {}),
    userLeftMac: vi.fn(async () => {}),
    setUserActive: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    disconnect: vi.fn(),
    onClose: vi.fn(() => () => {}),
  };
  const stopDaemonGracefully = vi.fn(async () => {
    await daemon.shutdown();
    daemon.disconnect();
  });
  const handlers = new Map<string, (event: unknown, message: unknown) => unknown>();
  const open = vi.fn<() => Promise<{ canceled: boolean; filePaths: string[] }>>();
  const save = vi.fn(async () => ({ canceled: true, filePath: "" }));
  const shown: { title: string; body: string; silent?: boolean; click(): void }[] = [];
  class Notification extends EventEmitter {
    static isSupported = () => true;
    constructor(private readonly content: { title: string; body: string }) { super(); }
    show() {
      shown.push({ ...this.content, click: () => void this.emit("click") });
      this.emit("show");
    }
  }
  const team = {
    hosting: options.team === "cannot host" ? Promise.reject(new Error(teamLink)) : Promise.resolve(),
    ordinary: () => undefined,
    useOrdinary: vi.fn(),
    openLink: vi.fn(() => "link-1"),
    reconnectNow: vi.fn(),
    close: vi.fn(),
  };
  team.hosting.catch(() => {});
  const engine = () => expect.unreachable();
  const startTeam = vi.fn((_options: Record<string, any>) => {
    if (options.team === "throws") throw new Error(teamLink);
    return options.team === "off" ? undefined : team;
  });

  const updater = {
    state: () => (options.updateReady ? { status: "ready" as const, version: "0.2.0" } : { status: "idle" as const }),
    subscribe: () => () => {},
    check: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
  };

  vi.doMock("electron", () => ({
    app, BrowserWindow: Window, Menu, powerMonitor, safeStorage, Notification,
    ipcMain: { handle: (channel: string, handler: (event: unknown, message: unknown) => unknown) => void handlers.set(channel, handler) },
    dialog: { showOpenDialog: open, showErrorBox: vi.fn(), showSaveDialog: save },
    shell: { openExternal: vi.fn() },
  }));
  vi.doMock("@gomsoon/daemon", () => ({
    resolveGomsoonHome: () => "/Users/dev/.gomsoon",
  }));
  vi.doMock("./daemon-manager.js", () => ({
    ensureDesktopDaemon: async () => daemon,
    stopDaemonGracefully,
  }));
  vi.doMock("./log-file.js", () => ({ logToFile: () => {} }));
  vi.doMock("./path-hydrate.js", () => ({ hydrateGuiProcessPath: () => {} }));
  vi.doMock("./login-item.js", () => ({ loginItemFor: () => ({}), startedAtLogin: () => !!options.atLogin }));
  vi.doMock("./notification-permission.js", () => ({ systemPermission: () => () => options.permission ?? "allowed" }));
  vi.doMock("./update-wiring.js", () => ({
    startMacUpdates: () => (options.isPackaged ? updater : expect.unreachable()),
  }));
  vi.doMock("./team/peer.js", () => ({ startTeam }));
  vi.doMock("./team/peer-window.js", () => ({ peerWindow: () => engine }));
  await import("./main.js");

  return {
    app, Menu, daemon, stopDaemonGracefully, team, startTeam, updater, windows, powerMonitor, safeStorage, engine, stopServing, save, shown, open,
    menuTemplate: () => menuTemplate,
    /** The page turning the notification sound on or off. */
    setSound: (enabled: boolean) =>
      handlers.get("gomsoon:set-notification-sound")!({ senderFrame: windows[0]!.webContents.mainFrame }, enabled),
    setKeepRunningAfterQuit: (keepRunningAfterQuit: boolean) =>
      handlers.get("gomsoon:desktop-settings-set")!(
        { senderFrame: windows[0]!.webContents.mainFrame },
        { keepRunningAfterQuit },
      ),
    pick: (senderFrame: unknown) => handlers.get("gomsoon:pick-folder")!({ senderFrame }, undefined),
    /** One call over the team bridge, from a frame showing `url`. */
    ask: async (message: unknown, url: string | undefined = "http://127.0.0.1:4100/") =>
      handlers.get("gomsoon:team")!({ senderFrame: url === undefined ? null : { url } }, message),
    ready: async () => {
      becomeReady();
      await vi.waitFor(() => expect(app.listenerCount("activate")).toBe(1));
    },
    openUrl: (url: string) => {
      const event = { preventDefault: vi.fn() };
      app.emit("open-url", event, url);
      expect(event.preventDefault).toHaveBeenCalled();
    },
  };
}

/** Everything the app loaded into or ran in any of its windows. */
const inPages = (windows: { loaded: string[]; scripts: string[] }[]) =>
  windows.flatMap((window) => [...window.loaded, ...window.scripts]).join("\n");

describe("team links in the app", () => {
  it("starts the team side with the app's own key folder and the system's key store", async () => {
    const app = await launch();
    await app.ready();
    expect(app.startTeam).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      env: process.env, folder: `${userData}/team-keys`, vault: app.safeStorage, engine: app.engine,
    }));
    expect(app.team.openLink).not.toHaveBeenCalled();
  });

  it("opens no window at a login start that no link asked for", async () => {
    const app = await launch({ atLogin: true });
    await app.ready();
    expect(app.windows).toHaveLength(0);
  });

  it("keeps a link that arrives before the start for the team side, and opens a window for it", async () => {
    const app = await launch({ atLogin: true });
    app.openUrl(teamLink);
    await app.ready();
    expect(app.team.openLink.mock.calls).toEqual([[teamLink]]);
    expect(app.windows).toHaveLength(1);
    expect(inPages(app.windows)).toBe("http://127.0.0.1:4100/");
  });

  it("hands the team side the newest of the team links that came before the start, readable or not", async () => {
    const app = await launch();
    app.openUrl(teamLink);
    app.openUrl("gomsoon://team#cut-short");
    app.openUrl(pairingLink);
    await app.ready();
    // The team side drops the older one: it must hear of the newer one, even a bad one.
    expect(app.team.openLink.mock.calls).toEqual([["gomsoon://team#cut-short"]]);
    expect(inPages(app.windows)).not.toContain("team#");
  });

  it("hands a link opened while running to the team side only, and brings the window forward", async () => {
    const app = await launch();
    await app.ready();
    app.openUrl(teamLink);
    expect(app.team.openLink.mock.calls).toEqual([[teamLink]]);
    expect(app.windows).toHaveLength(1);
    expect(app.windows[0]!.focus).toHaveBeenCalled();
    expect(inPages(app.windows)).toBe("http://127.0.0.1:4100/");
  });

  it("opens a window for a link when the app has none", async () => {
    const app = await launch();
    await app.ready();
    app.windows[0]!.close();
    app.openUrl(teamLink);
    await vi.waitFor(() => expect(app.windows).toHaveLength(2));
    expect(app.team.openLink.mock.calls).toEqual([[teamLink]]);
    expect(inPages(app.windows)).not.toContain("secret");
  });

  it("leaves a pairing link to the app's page", async () => {
    const app = await launch();
    app.openUrl(pairingLink);
    await app.ready();
    app.openUrl(pairingLink);
    expect(app.team.openLink).not.toHaveBeenCalled();
    const script = 'window.location.hash = "#offer=abc";';
    expect(app.windows[0]!.scripts).toEqual([script, script]);
  });

  it("keeps a team link out of the page when no team is configured", async () => {
    const app = await launch({ team: "off", atLogin: true });
    app.openUrl(teamLink);
    await app.ready();
    app.openUrl(teamLink);
    expect(inPages(app.windows)).toBe("http://127.0.0.1:4100/");
    app.powerMonitor.emit("resume");
    expect(app.daemon.reconnectRelayNow).toHaveBeenCalledOnce();
  });

  it.each(["throws", "cannot host"] as const)("goes on without a team side that %s, saying nothing of why", async (team) => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = await launch({ team });
    await app.ready();
    expect(app.windows).toHaveLength(1);
    await vi.waitFor(() => expect(warned.mock.calls).toEqual([["Team connections are unavailable"]]));
  });

  it("comes back to the app's window on activate, although the team window is still open", async () => {
    const app = await launch();
    await app.ready();
    app.app.emit("activate");
    expect(app.windows).toHaveLength(1);
    app.windows[0]!.close();
    app.app.emit("activate");
    await vi.waitFor(() => expect(app.windows).toHaveLength(2));
  });
});

describe("waking and quitting", () => {
  it("has the team side reach out again along with the relay, once for each wake", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const app = await launch();
    await app.ready();
    app.powerMonitor.emit("resume");
    app.powerMonitor.emit("unlock-screen");
    expect(app.team.reconnectNow).toHaveBeenCalledOnce();
    expect(app.daemon.reconnectRelayNow).toHaveBeenCalledOnce();
    clock.mockReturnValue(20_000);
    app.powerMonitor.emit("unlock-screen");
    expect(app.team.reconnectNow).toHaveBeenCalledTimes(2);
    // Going to sleep reaches for nothing.
    app.powerMonitor.emit("suspend");
    app.powerMonitor.emit("lock-screen");
    expect(app.team.reconnectNow).toHaveBeenCalledTimes(2);
  });

  it("closes the team side and stops the daemon at quit by default, exiting via app.exit(0)", async () => {
    const app = await launch();
    await app.ready();
    const event = { preventDefault: vi.fn() };
    app.app.emit("before-quit", event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(app.team.close).toHaveBeenCalledOnce();
    expect(app.stopDaemonGracefully).toHaveBeenCalledOnce();
    app.powerMonitor.emit("resume");
    expect(app.team.reconnectNow).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(app.app.exit).toHaveBeenCalledWith(0));
  });

  it("keeps the daemon running on Cmd+Q when keepRunningAfterQuit is enabled, and stops it via Quit and Stop Daemon", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const folder = mkdtempSync(join(tmpdir(), "gomsoon-keep-running-"));
    try {
      const app = await launch({ userData: folder });
      await app.ready();
      app.setKeepRunningAfterQuit(true);
      const event = { preventDefault: vi.fn() };
      app.app.emit("before-quit", event);
      await vi.waitFor(() => expect(app.app.exit).toHaveBeenCalledWith(0));
      expect(app.stopDaemonGracefully).not.toHaveBeenCalled();
      expect(app.daemon.disconnect).toHaveBeenCalledOnce();

      const app2 = await launch({ userData: folder });
      await app2.ready();
      const submenu = app2.menuTemplate()![0]!.submenu as MenuItemConstructorOptions[];
      const quitAndStop = submenu.find((item) => item.label === "Quit and Stop Daemon")!;
      expect(quitAndStop.accelerator).toBe("Option+Command+Q");
      quitAndStop.click?.({} as never, undefined, {} as never);
      expect(app2.app.quit).toHaveBeenCalledOnce();
      app2.app.emit("before-quit", { preventDefault: vi.fn() });
      await vi.waitFor(() => expect(app2.app.exit).toHaveBeenCalledWith(0));
      expect(app2.stopDaemonGracefully).toHaveBeenCalledOnce();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("sets the Gomsoon app menu and restarts cleanly after shutting down the daemon", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const order: string[] = [];
    const app = await launch();
    app.stopDaemonGracefully.mockImplementation(async () => { order.push("stopDaemon"); });
    app.app.relaunch.mockImplementation(() => { order.push("app.relaunch"); });
    app.app.exit.mockImplementation(() => { order.push("app.exit"); });
    await app.ready();

    expect(app.app.setAboutPanelOptions).toHaveBeenCalledWith({
      applicationName: "Gomsoon",
      applicationVersion: "0.0.0",
    });
    expect(app.Menu.setApplicationMenu).toHaveBeenCalledOnce();
    const submenu = app.menuTemplate()![0]!.submenu as MenuItemConstructorOptions[];
    const restartItem = submenu.find((item) => item.label === "Restart Gomsoon")!;
    expect(restartItem.accelerator).toBe("Alt+Command+R");

    // Repeated clicks while shutting down only trigger one relaunch.
    restartItem.click?.({} as never, undefined, {} as never);
    restartItem.click?.({} as never, undefined, {} as never);
    await vi.waitFor(() => expect(app.app.exit).toHaveBeenCalledOnce());
    expect(app.team.close).toHaveBeenCalledOnce();
    expect(order).toEqual(["stopDaemon", "app.relaunch", "app.exit"]);
  });

  it("installs a ready update instead of relaunching directly on Restart Gomsoon", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const app = await launch({ isPackaged: true, updateReady: true });
    await app.ready();

    const submenu = app.menuTemplate()![0]!.submenu as MenuItemConstructorOptions[];
    const restartItem = submenu.find((item) => item.label === "Restart Gomsoon")!;
    restartItem.click?.({} as never, undefined, {} as never);
    expect(app.updater.install).toHaveBeenCalledOnce();
    expect(app.app.relaunch).not.toHaveBeenCalled();
  });
});

describe("shared projects in the app", () => {
  it("tells the page an invitation's name and never its link", async () => {
    const app = await launch();
    await app.ready();
    app.openUrl(teamLink);
    expect(app.windows[0]!.sent).toEqual([["gomsoon:team-update", { type: "invitation", link: "link-1" }]]);
    expect(await app.ask({ op: "status" })).toEqual({
      ok: true, value: { configured: true, invitation: "link-1", shares: [], owned: [] },
    });
  });

  it("keeps the invitation that started the app for the page to ask about", async () => {
    const app = await launch({ atLogin: true });
    app.openUrl(teamLink);
    await app.ready();
    expect(await app.ask({ op: "status" })).toMatchObject({ value: { invitation: "link-1" } });
  });

  it("answers the team bridge for the app's own page alone", async () => {
    const app = await launch();
    await app.ready();
    for (const url of ["http://127.0.0.1:4101/", "http://127.0.0.1:41000/", "file:///team-peer.html", ""]) {
      expect(await app.ask({ op: "status" }, url)).toBeUndefined();
    }
    expect(await app.ask({ op: "status" }, "http://127.0.0.1:4100/chats")).toMatchObject({ ok: true });
  });

  it("answers that there is no team side when none is configured", async () => {
    const app = await launch({ team: "off" });
    await app.ready();
    expect(await app.ask({ op: "status" })).toEqual({ ok: false, code: "unsupported" });
  });

  it("serves a connected member with the daemon until the connection ends", async () => {
    const app = await launch();
    await app.ready();
    const actor = { share: "share-1" };
    const channel = {};
    const ended = new AbortController();
    app.startTeam.mock.calls[0]![0].onMember(actor, channel, ended.signal);
    expect(app.daemon.team.serve).toHaveBeenCalledExactlyOnceWith(actor, channel);
    expect(app.stopServing).not.toHaveBeenCalled();
    ended.abort();
    expect(app.stopServing).toHaveBeenCalledOnce();
  });

  it("notifies the owner once of each claim, and the click brings the app back", async () => {
    const app = await launch();
    await app.ready();
    const { onClaim } = app.startTeam.mock.calls[0]![0];
    onClaim("share-1");
    onClaim("share-1");
    await vi.waitFor(() => expect(app.windows[0]!.sent).toHaveLength(2));
    expect(app.shown.map(({ title, body }) => `${title}: ${body}`))
      .toEqual(["Someone is waiting to join: Sam asks to join a shared project."]);
    app.windows[0]!.close();
    app.shown[0]!.click();
    await vi.waitFor(() => expect(app.windows).toHaveLength(2));
  });

  it("shows no team notification that macOS does not allow", async () => {
    const app = await launch({ permission: "denied" });
    await app.ready();
    app.startTeam.mock.calls[0]![0].onClaim("share-1");
    await vi.waitFor(() => expect(app.windows[0]!.sent).toHaveLength(1));
    expect(app.shown).toEqual([]);
  });

  it("asks where a download goes with the system's own dialog", async () => {
    const app = await launch();
    await app.ready();
    const file = { op: "save", share: "share-1", kind: "download", body: { tree: "tree-1", path: "src/app.ts" } };
    expect(await app.ask(file)).toEqual({ ok: true, value: { saved: false } });
    expect(app.save).toHaveBeenCalledExactlyOnceWith(app.windows[0], { defaultPath: "app.ts" });
  });
});

it("shows notifications without sound once the page turns it off", async () => {
  const folder = mkdtempSync(join(tmpdir(), "gomsoon-sound-"));
  try {
    const app = await launch({ userData: folder });
    await app.ready();
    const { onClaim } = app.startTeam.mock.calls[0]![0];
    onClaim("share-1");
    await vi.waitFor(() => expect(app.shown).toHaveLength(1));
    app.setSound(false);
    onClaim("share-2");
    await vi.waitFor(() => expect(app.shown).toHaveLength(2));
    expect(app.shown.map((notification) => notification.silent)).toEqual([false, true]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("opens a single directory picker for the main app frame only", async () => {
  const app = await launch();
  await app.ready();
  const window = app.windows[0]!;
  const frame = window.webContents.mainFrame;
  expect(await app.pick({ ...frame })).toBeNull();
  frame.url = "https://example.org/";
  expect(await app.pick(frame)).toBeNull();
  expect(app.open).not.toHaveBeenCalled();
  frame.url = window.loaded[0]!;
  app.open.mockResolvedValueOnce({ canceled: true, filePaths: [] });
  expect(await app.pick(frame)).toBeNull();
  expect(app.open).toHaveBeenCalledWith(window, { properties: ["openDirectory"] });
  app.open.mockResolvedValueOnce({ canceled: false, filePaths: ["/some project"] });
  expect(await app.pick(frame)).toBe("/some project");
});
