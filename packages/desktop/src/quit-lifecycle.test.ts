import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopSettings, serveDesktopSettings } from "./desktop-settings.js";
import { createQuitLifecycle } from "./quit-lifecycle.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gomsoon-desktop-settings-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("desktopSettings", () => {
  it("defaults keepRunningAfterQuit to false and persists changes", () => {
    const file = join(makeTempDir(), "desktop-settings.json");
    const store = desktopSettings(file);
    expect(store.get()).toEqual({ keepRunningAfterQuit: false });

    store.set({ keepRunningAfterQuit: true });
    expect(store.get()).toEqual({ keepRunningAfterQuit: true });

    const reloaded = desktopSettings(file);
    expect(reloaded.get()).toEqual({ keepRunningAfterQuit: true });
  });

  it("restricts IPC handlers to the app main frame origin", () => {
    const file = join(makeTempDir(), "desktop-settings.json");
    const store = desktopSettings(file);
    const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();
    const mainFrame = { url: "http://127.0.0.1:7420/settings" };
    serveDesktopSettings(
      {
        mainFrame: mainFrame as never,
        ipc: { handle: (ch: string, fn: (event: unknown, payload?: unknown) => unknown) => void handlers.set(ch, fn) } as never,
      },
      "http://127.0.0.1:7420",
      store,
    );

    expect(handlers.get("gomsoon:desktop-settings-get")!({ senderFrame: mainFrame })).toEqual({
      keepRunningAfterQuit: false,
    });
    expect(
      handlers.get("gomsoon:desktop-settings-set")!({ senderFrame: mainFrame }, { keepRunningAfterQuit: true }),
    ).toEqual({ keepRunningAfterQuit: true });

    expect(() =>
      handlers.get("gomsoon:desktop-settings-get")!({ senderFrame: { url: "https://evil.example/" } }),
    ).toThrow();
    expect(() =>
      handlers.get("gomsoon:desktop-settings-set")!({ senderFrame: mainFrame }, { keepRunningAfterQuit: "yes" }),
    ).toThrow();
  });
});

describe("createQuitLifecycle", () => {
  it("stops the daemon and exits with app.exit(0) when keepRunningAfterQuit is false", async () => {
    const app = { quit: vi.fn(), exit: vi.fn() };
    const cleanup = vi.fn(async () => {});
    const lifecycle = createQuitLifecycle({
      app,
      getKeepRunningAfterQuit: () => false,
      cleanup,
    });

    const event = { preventDefault: vi.fn() };
    lifecycle.handleBeforeQuit(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
    expect(cleanup).toHaveBeenCalledExactlyOnceWith({ stopDaemon: true });
  });

  it("keeps the daemon running on normal quit when keepRunningAfterQuit is true", async () => {
    const app = { quit: vi.fn(), exit: vi.fn() };
    const cleanup = vi.fn(async () => {});
    const lifecycle = createQuitLifecycle({
      app,
      getKeepRunningAfterQuit: () => true,
      cleanup,
    });

    const event = { preventDefault: vi.fn() };
    lifecycle.handleBeforeQuit(event);
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
    expect(cleanup).toHaveBeenCalledExactlyOnceWith({ stopDaemon: false });
  });

  it("stops the daemon even when keepRunningAfterQuit is true if quitAndStopDaemon is triggered", async () => {
    const app = { quit: vi.fn(), exit: vi.fn() };
    const cleanup = vi.fn(async () => {});
    const lifecycle = createQuitLifecycle({
      app,
      getKeepRunningAfterQuit: () => true,
      cleanup,
    });

    lifecycle.quitAndStopDaemon();
    expect(app.quit).toHaveBeenCalledOnce();
    lifecycle.handleBeforeQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
    expect(cleanup).toHaveBeenCalledExactlyOnceWith({ stopDaemon: true });
  });

  it("ignores repeated before-quit events while shutdown is in progress and allows update handoff", async () => {
    const app = { quit: vi.fn(), exit: vi.fn() };
    let finishCleanup!: () => void;
    const cleanup = vi.fn(() => new Promise<void>((resolve) => { finishCleanup = resolve; }));
    const lifecycle = createQuitLifecycle({
      app,
      getKeepRunningAfterQuit: () => false,
      cleanup,
    });

    const first = { preventDefault: vi.fn() };
    const second = { preventDefault: vi.fn() };
    lifecycle.handleBeforeQuit(first);
    lifecycle.handleBeforeQuit(second);
    expect(first.preventDefault).toHaveBeenCalledOnce();
    expect(second.preventDefault).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();

    finishCleanup();
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
  });

  it("always stops daemon on prepareForUpdateInstall and does not prevent subsequent update quit", async () => {
    const app = { quit: vi.fn(), exit: vi.fn() };
    const cleanup = vi.fn(async () => {});
    const lifecycle = createQuitLifecycle({
      app,
      getKeepRunningAfterQuit: () => true,
      cleanup,
    });

    await lifecycle.prepareForUpdateInstall();
    expect(cleanup).toHaveBeenCalledExactlyOnceWith({ stopDaemon: true });

    const event = { preventDefault: vi.fn() };
    lifecycle.handleBeforeQuit(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });
});
