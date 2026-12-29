/**
 * Main body of the detached desktop-managed daemon process.
 * Loaded dynamically by desktop-runner.ts after ELECTRON_RUN_AS_NODE is cleared.
 */
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { killAllTrackedChatChildGroups } from "./chat/chat-runtime.js";
import {
  createDesktopBridgeHost,
  desktopSocketPath,
  removeRuntimeInfo,
  startDesktopBridge,
  writeRuntimeInfo,
  type DaemonRuntimeInfo,
} from "./desktop-bridge.js";
import { sanitizeHostStartupEnv } from "./accounts/env-hygiene.js";
import { resolveGomsoonHome, startDaemon } from "./index.js";
import { configureGuestRuntime } from "./team/guest.js";
import { startShared } from "./shared-projects/wiring.js";
import { teamVault } from "./shared-projects/vault.js";
import type { Vault } from "./shared-projects/invite.js";

async function readVault(): Promise<Vault> {
  const key = Buffer.alloc(32);
  let offset = 0;
  try {
    for await (const chunk of process.stdin) {
      if (offset + chunk.length > key.length) throw new Error("Invalid team key");
      offset += chunk.copy(key, offset);
      chunk.fill(0);
    }
    if (offset !== key.length) throw new Error("Incomplete team key");
    return teamVault(key);
  } finally {
    key.fill(0);
  }
}

const MAX_LOG_BYTES = 1_000_000;

function attachDaemonLogFile(folder: string): void {
  const file = join(folder, "gomsoon.log");
  let size: number | null = null;
  const open = (): number => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    appendFileSync(file, "", { mode: 0o600 });
    chmodSync(file, 0o600);
    return statSync(file).size;
  };
  const write = (level: string, args: unknown[]) => {
    const text = Buffer.from(`${new Date().toISOString()} ${level} ${format(...args)}`);
    const line = Buffer.concat([text.subarray(0, MAX_LOG_BYTES - 1), Buffer.from("\n")]);
    try {
      size ??= open();
      if (size > 0 && size + line.length > MAX_LOG_BYTES) {
        renameSync(file, join(folder, "gomsoon.old.log"));
        size = 0;
      }
      appendFileSync(file, line, { mode: 0o600 });
      size += line.length;
    } catch {
      size = null;
    }
  };
  const { error, warn } = console;
  console.error = (...args: unknown[]) => {
    error.apply(console, args);
    write("error", args);
  };
  console.warn = (...args: unknown[]) => {
    warn.apply(console, args);
    write("warn", args);
  };
  process.on("uncaughtExceptionMonitor", (reason) => write("crash", [reason]));
}

function consumeEnv(name: string): string | undefined {
  const value = process.env[name];
  delete process.env[name];
  return value;
}

sanitizeHostStartupEnv(process.env);
const homeDir = resolveGomsoonHome();
attachDaemonLogFile(join(homeDir, "logs"));

const staticDir = consumeEnv("GOMSOON_STATIC_DIR") || undefined;
const appVersion = consumeEnv("GOMSOON_APP_VERSION") || "0.0.0";
const managedByDesktop = consumeEnv("GOMSOON_MANAGED_BY_DESKTOP") === "1";
const teamResources = consumeEnv("GOMSOON_TEAM_RESOURCES");
const teamFolder = consumeEnv("GOMSOON_TEAM_KEY_FOLDER");
const vault = teamFolder && managedByDesktop ? await readVault() : undefined;
const teamCache = consumeEnv("GOMSOON_TEAM_CACHE");
const packaged = consumeEnv("GOMSOON_APP_PACKAGED") === "1";
const portEnv = consumeEnv("GOMSOON_PORT");
const port = portEnv !== undefined && portEnv !== "" ? Number(portEnv) : undefined;

if (teamResources && teamCache) {
  configureGuestRuntime({
    resources: teamResources,
    cache: teamCache,
    packaged,
  });
}

const host = createDesktopBridgeHost();
const daemon = await startDaemon({
  checkCliUpdates: true,
  homeDir,
  staticDir,
  appVersion,
  config: port !== undefined && Number.isFinite(port) ? { port } : undefined,
  loginItem: host.loginItem,
  notificationSender: host.notificationSender,
  userIsHere: host.userIsHere,
});

// Even with no setup server the owner can inspect and discard local changes.
let engine: Promise<ReturnType<typeof import("./shared-projects/rtc.js").createPeerEngine>> | undefined;
const shared = startShared({
  env: vault ? process.env : {},
  folder: join(teamFolder || homeDir, "v2"),
  vault: vault ?? {
    isEncryptionAvailable: () => false,
    encryptString() { throw new Error("Locked"); },
    decryptString() { throw new Error("Locked"); },
  },
  engine: () => engine ??= import("./shared-projects/rtc.js").then(({ createPeerEngine }) => createPeerEngine()),
  daemon: daemon.team,
  tell: (update) => host.sharedUpdate(update),
  notify: (title, body, target) => host.sharedNotify(title, body, target),
});

const socketPath = desktopSocketPath(homeDir);
const runtimeInfo: DaemonRuntimeInfo = {
  pid: process.pid,
  teamUnlocked: !!vault,
  host: daemon.host,
  port: daemon.port,
  appVersion,
  managedByDesktop,
  desktopSocket: socketPath,
  startedAt: new Date().toISOString(),
};

let shuttingDown = false;
let bridge: Awaited<ReturnType<typeof startDesktopBridge>> | undefined;

const shutdown = () => {
  if (shuttingDown) {
    killAllTrackedChatChildGroups();
    process.exit(1);
  }
  shuttingDown = true;
  const forceTimer = setTimeout(() => {
    killAllTrackedChatChildGroups();
    process.exit(1);
  }, 3500);
  forceTimer.unref();
  void (async () => {
    shared.close();
    await engine?.then((rtc) => rtc.close()).catch(() => undefined);
    await bridge?.close().catch(() => undefined);
    await removeRuntimeInfo(homeDir, process.pid).catch(() => undefined);
    await daemon.close().catch(() => undefined);
  })().finally(() => process.exit(0));
};

try {
  bridge = await startDesktopBridge({
    socketPath,
    info: runtimeInfo,
    host,
    daemon,
    shared,
    onShutdown: shutdown,
  });
  await writeRuntimeInfo(homeDir, runtimeInfo);
} catch (error) {
  console.error(`[gomsoon] failed to start desktop bridge in ${join(homeDir, "daemon.json")}:`, error);
  await daemon.close().catch(() => undefined);
  process.exit(1);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
