import { describe, expect, it, vi } from "vitest";
import { createMacUpdater, type MacUpdaterDeps } from "./updater.js";

function release(version: string) {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    assets: [{ name: "latest-mac.yml" }],
  };
}

function setup(releases: unknown, currentVersion = "0.1.0") {
  const listeners = { error: [] as Array<(error: Error) => void>, staged: [] as Array<() => void> };
  const backend = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowDowngrade: true,
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => undefined),
    quitAndInstall: vi.fn(),
    on: (_event: "error", listener: (error: Error) => void) => listeners.error.push(listener),
  };
  const fetchReleases = vi.fn(async () => releases);
  const beforeInstall = vi.fn(async () => undefined);
  const installFailed = vi.fn();
  const deps: MacUpdaterDeps = {
    currentVersion,
    fetchReleases,
    backend,
    onStaged: (listener) => listeners.staged.push(listener),
    beforeInstall,
    installFailed,
  };
  const updater = createMacUpdater(deps);
  return {
    updater,
    backend,
    fetchReleases,
    beforeInstall,
    installFailed,
    stage: () => listeners.staged.forEach((listener) => listener()),
    fail: () => listeners.error.forEach((listener) => listener(new Error("signature does not match"))),
  };
}

describe("createMacUpdater", () => {
  it("downloads a newer version from that release", async () => {
    const { updater, backend } = setup([release("0.2.0")]);

    await updater.check();

    expect(backend.setFeedURL).toHaveBeenCalledWith({
      provider: "generic",
      url: "https://github.com/gomsoon-org/gomsoon/releases/download/v0.2.0",
    });
    expect(backend.checkForUpdates).toHaveBeenCalledOnce();
    expect(backend.autoDownload).toBe(true);
    expect(backend.autoInstallOnAppQuit).toBe(true);
    expect(backend.allowDowngrade).toBe(false);
    expect(updater.state()).toEqual({ status: "downloading", version: "0.2.0" });
  });

  it("does nothing when there is no newer version", async () => {
    const { updater, backend } = setup([release("0.1.0")]);

    await updater.check();

    expect(backend.checkForUpdates).not.toHaveBeenCalled();
    expect(updater.state()).toEqual({ status: "idle" });
  });

  it("offers the install only once macOS has accepted the download", async () => {
    const { updater, stage } = setup([release("0.2.0")]);
    const seen: unknown[] = [];
    updater.subscribe((state) => seen.push(state));

    await updater.check();
    stage();

    expect(updater.state()).toEqual({ status: "ready", version: "0.2.0" });
    expect(seen).toEqual([
      { status: "downloading", version: "0.2.0" },
      { status: "ready", version: "0.2.0" },
    ]);
  });

  it("withdraws the offer when the download is rejected", async () => {
    const { updater, stage, fail, backend } = setup([release("0.2.0")]);
    await updater.check();
    stage();

    fail();

    expect(updater.state()).toEqual({ status: "idle" });
    await updater.install();
    expect(backend.quitAndInstall).not.toHaveBeenCalled();
  });

  it("tries again later after a failed check or download", async () => {
    const { updater, backend, fetchReleases } = setup([release("0.2.0")]);
    fetchReleases.mockRejectedValueOnce(new Error("offline"));
    backend.checkForUpdates.mockRejectedValueOnce(new Error("cut off"));

    await updater.check();
    expect(updater.state()).toEqual({ status: "idle" });
    await updater.check();
    expect(updater.state()).toEqual({ status: "idle" });
    await updater.check();

    expect(updater.state()).toEqual({ status: "downloading", version: "0.2.0" });
  });

  it("does not start a second download while one is running or waiting", async () => {
    const { updater, fetchReleases, stage } = setup([release("0.2.0")]);

    await Promise.all([updater.check(), updater.check()]);
    await updater.check();
    stage();
    await updater.check();

    expect(fetchReleases).toHaveBeenCalledOnce();
  });

  it("goes on checking when the updater finds nothing to download after all", async () => {
    const { updater, backend } = setup([release("0.2.0")]);
    backend.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: false } as never);

    await updater.check();

    expect(updater.state()).toEqual({ status: "idle" });
    await updater.check();
    expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("restarts the app when the install fails after the app's work was shut down", async () => {
    const { updater, stage, fail, installFailed } = setup([release("0.2.0")]);
    await updater.check();
    stage();

    await updater.install();
    fail();

    expect(installFailed).toHaveBeenCalledOnce();
  });

  it("leaves the app running when a download fails", async () => {
    const { updater, fail, installFailed } = setup([release("0.2.0")]);
    await updater.check();

    fail();

    expect(installFailed).not.toHaveBeenCalled();
  });

  it("shuts the app's work down before installing", async () => {
    const { updater, stage, beforeInstall, backend } = setup([release("0.2.0")]);
    const order: string[] = [];
    beforeInstall.mockImplementation(async () => void order.push("shut down"));
    backend.quitAndInstall.mockImplementation(() => void order.push("install"));
    await updater.check();
    stage();

    await Promise.all([updater.install(), updater.install()]);

    expect(order).toEqual(["shut down", "install"]);
  });
});
