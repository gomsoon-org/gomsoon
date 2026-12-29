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

it("keeps team hosting unlocked across desktop disconnects but starts locked without the key", async () => {
  const homeDir = makeTempDir();
  const teamFolder = join(homeDir, "team-keys");
  const options = { homeDir, teamFolder, appVersion: "test", isPackaged: false, port: 0, handlers: {} };
  const teamStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  };
  const old = process.env.GOMSOON_TEAM_SIGNALING_URL;
  process.env.GOMSOON_TEAM_SIGNALING_URL = "ws://127.0.0.1:1";
  try {
    const first = await ensureDesktopDaemon({ ...options, teamStorage });
    spawnedPids.add(first.info.pid);
    expect(await first.shared.handle({ op: "status" })).toMatchObject({ ok: true, value:{ configured: true } });
    first.disconnect();
    const second = await ensureDesktopDaemon(options);
    expect(second.info.pid).toBe(first.info.pid);
    expect(await second.shared.handle({ op: "status" })).toMatchObject({ ok: true });
    await stopDaemonGracefully(second);
    spawnedPids.delete(first.info.pid);
    const locked = await ensureDesktopDaemon(options);
    spawnedPids.add(locked.info.pid);
    expect(await locked.shared.handle({ op: "status" })).toMatchObject({ ok: false });
    await stopDaemonGracefully(locked);
    spawnedPids.delete(locked.info.pid);
    const restored = await ensureDesktopDaemon({ ...options, teamStorage });
    spawnedPids.add(restored.info.pid);
    expect(await restored.shared.handle({ op: "status" })).toMatchObject({ ok: true });
    await stopDaemonGracefully(restored);
    spawnedPids.delete(restored.info.pid);
  } finally {
    if (old === undefined) delete process.env.GOMSOON_TEAM_SIGNALING_URL;
    else process.env.GOMSOON_TEAM_SIGNALING_URL = old;
  }
}, 30000);

it("supplies discovery only to packaged apps without a custom endpoint", async () => {
  const { teamEnvironment } = await import("./daemon-manager.js");
  expect(teamEnvironment(false, {})).toEqual({});
  expect(teamEnvironment(true, {})).toEqual({
    GOMSOON_TEAM_SIGNALING_URL: "wss://relay.gomsoon.com/signal",
    GOMSOON_TEAM_STUN_URLS: "stun:relay.gomsoon.com:3478",
  });
  expect(teamEnvironment(true, { GOMSOON_TEAM_SIGNALING_URL: "wss://example.org/signal" })).toEqual({});
  expect(teamEnvironment(true, { GOMSOON_TEAM_SIGNALING_URL: "" })).toEqual({});
  expect(teamEnvironment(true, { GOMSOON_TEAM_STUN_URLS: "" })).not.toHaveProperty("GOMSOON_TEAM_STUN_URLS");
});
