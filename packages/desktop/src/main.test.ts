/**
 * How the app hands team links and wake-ups to the team side. Electron, the
 * daemon and the team side are stand-ins: nothing is registered with the system,
 * and nothing of this computer's is read or written.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  atLogin?: boolean;
  /** What starting the team side does; by default there is one. */
  team?: "off" | "throws" | "cannot host";
}

/** Loads the app's entry point afresh. It does nothing more until `ready` is called. */
async function launch(options: Launch = {}) {
  vi.resetModules();
  const windows: Window[] = [];
  let becomeReady!: () => void;
  const ready = new Promise<void>((resolve) => { becomeReady = resolve; });

  // No way to register a protocol handler: trying to would fail the test.
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    whenReady: () => ready,
    getPath: () => userData,
    getVersion: () => "0.0.0",
    focus: vi.fn(),
    quit: vi.fn(),
  });
  class Window extends EventEmitter {
    /** The hidden team window is one of these too, and always open. */
    static getAllWindows = () => [{}, ...windows];
    readonly loaded: string[] = [];
    /** Everything the app ran in the page. */
    readonly scripts: string[] = [];
    readonly focus = vi.fn();
    readonly webContents = {
      setWindowOpenHandler: () => {},
      executeJavaScript: async (script: string) => void this.scripts.push(script),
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
  const daemon = { port: 4100, close: vi.fn(async () => {}), reconnectRelayNow: vi.fn(), userLeftMac: vi.fn() };
  const team = {
    hosting: options.team === "cannot host" ? Promise.reject(new Error(teamLink)) : Promise.resolve(),
    openLink: vi.fn(() => "link-1"),
    reconnectNow: vi.fn(),
    close: vi.fn(),
  };
  team.hosting.catch(() => {});
  const engine = () => expect.unreachable();
  const startTeam = vi.fn(() => {
    if (options.team === "throws") throw new Error(teamLink);
    return options.team === "off" ? undefined : team;
  });

  vi.doMock("electron", () => ({
    app, BrowserWindow: Window, powerMonitor, safeStorage,
    dialog: { showErrorBox: vi.fn() },
    Notification: class { static isSupported = () => false; },
    shell: { openExternal: vi.fn() },
  }));
  vi.doMock("@gomsoon/daemon", () => ({
    resolveGomsoonHome: () => "/Users/dev/.gomsoon", startDaemon: async () => daemon,
  }));
  vi.doMock("@gomsoon/daemon/dist/team/guest.js", () => ({ configureGuestRuntime: () => {} }));
  vi.doMock("./log-file.js", () => ({ logToFile: () => {} }));
  vi.doMock("./path-hydrate.js", () => ({ hydrateGuiProcessPath: () => {} }));
  vi.doMock("./login-item.js", () => ({ loginItemFor: () => ({}), startedAtLogin: () => !!options.atLogin }));
  vi.doMock("./notification-permission.js", () => ({ systemPermission: () => ({}) }));
  vi.doMock("./update-wiring.js", () => ({ startMacUpdates: () => expect.unreachable() }));
  vi.doMock("./team/peer.js", () => ({ startTeam }));
  vi.doMock("./team/peer-window.js", () => ({ peerWindow: () => engine }));
  await import("./main.js");

  return {
    app, daemon, team, startTeam, windows, powerMonitor, safeStorage, engine,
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

  it("closes the team side at quit, and wakes it no more", async () => {
    const app = await launch();
    await app.ready();
    const event = { preventDefault: vi.fn() };
    app.app.emit("before-quit", event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(app.team.close).toHaveBeenCalledOnce();
    expect(app.daemon.close).toHaveBeenCalledOnce();
    app.powerMonitor.emit("resume");
    expect(app.team.reconnectNow).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(app.app.quit).toHaveBeenCalled());
  });
});
