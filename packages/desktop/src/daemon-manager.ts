/**
 * Manages the detached Gomsoon daemon process: reattaches when a matching
 * version is already running, replaces it cleanly on version mismatch, or
 * spawns a new detached daemon via ELECTRON_RUN_AS_NODE=1.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import {
  connectDesktopBridge,
  desktopSocketPath,
  readRuntimeInfo,
  type DesktopBridgeClient,
  type DesktopBridgeClientHandlers,
} from "@gomsoon/daemon";
import type { Vault } from "@gomsoon/daemon/dist/shared-projects/invite.js";
import { unlockTeam } from "./team/unlock.js";

/** Leave custom installations (including an explicit opt-out) entirely alone. */
export function teamEnvironment(packaged: boolean, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!packaged || env.GOMSOON_TEAM_SIGNALING_URL !== undefined) return {};
  return {
    GOMSOON_TEAM_SIGNALING_URL: "wss://relay.gomsoon.com/signal",
    ...(env.GOMSOON_TEAM_STUN_URLS === undefined ? { GOMSOON_TEAM_STUN_URLS: "stun:relay.gomsoon.com:3478" } : {}),
  };
}

const STARTUP_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 100;
const STOP_TIMEOUT_MS = 3_500;
const SIGTERM_WAIT_MS = 1_500;
const SIGKILL_WAIT_MS = 500;

export interface EnsureDesktopDaemonOptions {
  homeDir: string;
  appVersion: string;
  isPackaged: boolean;
  staticDir?: string;
  teamResources?: string;
  teamCache?: string;
  teamFolder?: string;
  teamStorage?: Vault;
  port?: number;
  signal?: AbortSignal;
  handlers: DesktopBridgeClientHandlers;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  return !isProcessAlive(pid);
}

async function terminatePid(pid: number): Promise<void> {
  if (!isProcessAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  if (await waitForExit(pid, SIGTERM_WAIT_MS)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
  await waitForExit(pid, SIGKILL_WAIT_MS);
}

export async function stopDaemonGracefully(
  client: DesktopBridgeClient,
  timeoutMs = STOP_TIMEOUT_MS,
): Promise<void> {
  const pid = client.info.pid;
  try {
    await Promise.race([client.shutdown(), sleep(2_000)]);
  } catch {
    // Bridge may already be closing; fall through to PID check.
  } finally {
    client.disconnect();
  }
  if (await waitForExit(pid, timeoutMs)) return;
  await terminatePid(pid);
}

function resolveRunnerPath(): string {
  const req = createRequire(import.meta.url);
  return req.resolve("@gomsoon/daemon/dist/desktop-runner.js");
}

async function tryConnectExisting(
  homeDir: string,
  handlers: DesktopBridgeClientHandlers,
): Promise<DesktopBridgeClient | null> {
  const info = await readRuntimeInfo(homeDir);
  const candidates = new Set<string>([desktopSocketPath(homeDir)]);
  if (info?.desktopSocket) candidates.add(info.desktopSocket);
  for (const sock of candidates) {
    try {
      return await connectDesktopBridge(sock, handlers);
    } catch {
      // Not listening on this socket.
    }
  }
  return null;
}

export async function ensureDesktopDaemon(
  options: EnsureDesktopDaemonOptions,
): Promise<DesktopBridgeClient> {
  const { homeDir, appVersion, isPackaged, staticDir, teamResources, teamCache, port, signal, handlers } = options;

  const existing = await tryConnectExisting(homeDir, handlers);
  if (existing) {
    if (existing.info.appVersion === appVersion) {
      return existing;
    }
    // App was updated while an older daemon stayed alive: replace cleanly.
    await stopDaemonGracefully(existing);
  } else {
    const stale = await readRuntimeInfo(homeDir);
    if (stale && stale.managedByDesktop && stale.appVersion !== appVersion && isProcessAlive(stale.pid)) {
      await terminatePid(stale.pid);
    }
  }

  if (signal?.aborted) {
    throw new Error("Daemon startup cancelled");
  }

  const runnerPath = resolveRunnerPath();
  const { teamFolder, teamStorage } = options;
  let key: Buffer | undefined;
  const defaults = teamEnvironment(isPackaged, process.env);
  if (teamFolder && teamStorage && (process.env.GOMSOON_TEAM_SIGNALING_URL ?? defaults.GOMSOON_TEAM_SIGNALING_URL)) {
    try {
      key = await unlockTeam(teamFolder, teamStorage);
    } catch {
      // A locked keychain must never cause replacement of the existing identity.
      console.warn("Team storage is locked. Restart the daemon after unlocking the keychain.");
    }
  }
  if (signal?.aborted) {
    key?.fill(0);
    throw new Error("Daemon startup cancelled");
  }
  let exitedCode: number | null = null;
  let exitedSignal: NodeJS.Signals | null = null;
  const child = spawn(process.execPath, [runnerPath], {
    detached: true,
    stdio: [key ? "pipe" : "ignore", "ignore", "ignore"],
    env: {
      ...process.env,
      ...defaults,
      ELECTRON_RUN_AS_NODE: "1",
      GOMSOON_HOME: homeDir,
      GOMSOON_TEAM_KEY_FOLDER: key ? teamFolder : "",
      GOMSOON_APP_VERSION: appVersion,
      GOMSOON_MANAGED_BY_DESKTOP: "1",
      GOMSOON_APP_PACKAGED: isPackaged ? "1" : "0",
      ...(staticDir ? { GOMSOON_STATIC_DIR: staticDir } : {}),
      ...(teamResources ? { GOMSOON_TEAM_RESOURCES: teamResources } : {}),
      ...(teamCache ? { GOMSOON_TEAM_CACHE: teamCache } : {}),
      ...(port !== undefined ? { GOMSOON_PORT: String(port) } : {}),
    },
  });
  // The only recipient is the child just spawned. Never send keys to a
  // reattached socket, the environment, command line or renderer.
  if (key && child.stdin) {
    const bytes = key;
    child.stdin.once("error", () => bytes.fill(0));
    child.stdin.end(bytes, () => bytes.fill(0));
  }
  child.once("exit", (code, sig) => {
    exitedCode = code;
    exitedSignal = sig;
  });
  child.unref();

  const sock = desktopSocketPath(homeDir);
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      if (child.pid) await terminatePid(child.pid);
      throw new Error("Daemon startup cancelled");
    }
    if (exitedCode !== null || exitedSignal !== null) {
      throw new Error(
        `Gomsoon daemon exited before becoming ready (code=${exitedCode ?? "null"}, signal=${exitedSignal ?? "null"})`,
      );
    }
    try {
      return await connectDesktopBridge(sock, handlers);
    } catch {
      await sleep(POLL_INTERVAL_MS);
    }
  }
  if (child.pid) await terminatePid(child.pid);
  throw new Error("Timed out waiting for Gomsoon daemon to start");
}
