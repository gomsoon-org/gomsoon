/**
 * Lets one daemon at a time use a data folder: a second one on another port would run every
 * schedule again and overwrite the first one's files. The holder listens on a local socket, which
 * stops answering when the process dies.
 */
import { createHash } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** The longest socket path macOS takes. */
const MAX_SOCKET_PATH = 103;
/** Longer than a daemon takes from binding the path to listening on it. */
const SETTLE_MS = 50;
/** A replacement this old belongs to a daemon that died during it. */
const ABANDONED_MS = 3_000;
/** How often a waiting daemon asks for the folder again. */
const RETRY_MS = 100;

/** Someone else has bound the path. */
const taken = (error: unknown) =>
  ["EADDRINUSE", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "");

export function socketPath(homeDir: string): string {
  const inside = join(resolve(homeDir), "daemon.sock");
  if (Buffer.byteLength(inside) <= MAX_SOCKET_PATH) return inside;
  const name = createHash("sha256").update(resolve(homeDir)).digest("hex").slice(0, 16);
  return join("/tmp", `gomsoon-${name}.sock`);
}

const listen = (path: string) =>
  new Promise<Server>((done, fail) => {
    const server = createServer((connection) => connection.destroy());
    server.once("error", fail);
    server.listen(path, () => done(server));
  });

const answers = (path: string) =>
  new Promise<boolean>((done) => {
    const connection = connect(path);
    connection.once("connect", () => {
      connection.destroy();
      done(true);
    });
    connection.once("error", () => done(false));
  });

/**
 * Takes over a path whose holder does not answer. One daemon at a time does this, so that two
 * cannot each remove the other's new socket. Null when the path is not this daemon's to take.
 */
async function replace(path: string): Promise<Server | null> {
  const guard = `${path}.taking`;
  try {
    await writeFile(guard, "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const since = (await stat(guard).catch(() => null))?.mtimeMs;
    // The next claim can then try again.
    if (since !== undefined && Date.now() - since > ABANDONED_MS) await rm(guard, { force: true });
    return null;
  }
  try {
    await sleep(SETTLE_MS);
    if (await answers(path)) return null;
    await rm(path, { force: true });
    return await listen(path);
  } catch (error) {
    if (taken(error)) return null;
    throw error;
  } finally {
    await rm(guard, { force: true });
  }
}

/** Returns how to give the folder up, or null when another daemon has it. */
export async function claimHome(homeDir: string): Promise<(() => Promise<void>) | null> {
  if (process.platform === "win32") return async () => undefined;
  const path = socketPath(homeDir);
  await mkdir(homeDir, { recursive: true });
  let server: Server | null;
  try {
    server = await listen(path);
  } catch (error) {
    if (!taken(error)) throw error;
    server = (await answers(path)) ? null : await replace(path);
  }
  if (!server) return null;
  const held = server;
  held.unref();
  return () => new Promise<void>((done) => held.close(() => done()));
}

/** Takes the folder, waiting for a daemon that is quitting. Throws when it stays taken. */
export async function holdHome(homeDir: string, waitMs: number): Promise<() => Promise<void>> {
  const until = Date.now() + waitMs;
  for (;;) {
    // A daemon that cannot make the socket at all still starts: not starting would be worse.
    const release = await claimHome(homeDir).catch((error: unknown) => {
      console.warn("[gomsoon] could not check for a second daemon:", error);
      return async () => undefined;
    });
    if (release) return release;
    if (Date.now() >= until) {
      throw new Error(
        `Another Gomsoon daemon is already using ${homeDir}. ` +
          // True for the Mac app too, which does not read GOMSOON_PORT.
          'Quit it first, or run with another GOMSOON_HOME whose config.json has another "port".',
      );
    }
    await sleep(RETRY_MS);
  }
}
