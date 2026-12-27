import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readRuntimeInfo } from "@gomsoon/daemon";
import { ensureDesktopDaemon, stopDaemonGracefully } from "./daemon-manager.js";

const tempDirs: string[] = [];
const spawnedPids = new Set<number>();

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gomsoon-dm-"));
  tempDirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  for (const pid of spawnedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  spawnedPids.clear();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ensureDesktopDaemon (detached daemon integration)", () => {
  it("spawns detached, survives disconnect, reattaches on same version, replaces on version mismatch, and stops cleanly", async () => {
    const homeDir = makeTempDir();

    // 1. Spawn detached daemon v1.0.0
    const first = await ensureDesktopDaemon({
      homeDir,
      appVersion: "1.0.0",
      isPackaged: false,
      port: 0,
      handlers: {},
    });
    spawnedPids.add(first.info.pid);
    expect(first.info.appVersion).toBe("1.0.0");
    expect(first.info.managedByDesktop).toBe(true);
    expect(isAlive(first.info.pid)).toBe(true);

    // 2. Disconnect without shutting down -> daemon keeps running
    const firstPid = first.info.pid;
    const firstPort = first.port;
    first.disconnect();
    expect(isAlive(firstPid)).toBe(true);
    const health = await fetch(`http://127.0.0.1:${firstPort}/healthz`);
    expect(health.ok).toBe(true);

    // 3. Reattach with same version -> reuses exact same PID and port
    const reattached = await ensureDesktopDaemon({
      homeDir,
      appVersion: "1.0.0",
      isPackaged: false,
      port: 0,
      handlers: {},
    });
    expect(reattached.info.pid).toBe(firstPid);
    expect(reattached.port).toBe(firstPort);
    reattached.disconnect();

    // 4. Reattach with newer version -> stops old daemon and spawns new version
    const upgraded = await ensureDesktopDaemon({
      homeDir,
      appVersion: "1.1.0",
      isPackaged: false,
      port: 0,
      handlers: {},
    });
    spawnedPids.add(upgraded.info.pid);
    expect(upgraded.info.appVersion).toBe("1.1.0");
    expect(upgraded.info.pid).not.toBe(firstPid);
    expect(isAlive(firstPid)).toBe(false);

    // 5. Graceful stop removes runtime info and terminates daemon
    const upgradedPid = upgraded.info.pid;
    await stopDaemonGracefully(upgraded);
    expect(isAlive(upgradedPid)).toBe(false);
    expect(await readRuntimeInfo(homeDir)).toBeNull();
  }, 20_000);
});
