import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, rm, rmdir } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

const MAX_UNIX_SOCKET_BYTES = 96;
const MAX_LINE_BYTES = 32 * 1024;
const MAX_CONFIRM_UTF16_TOTAL = 4000;
const DEFAULT_READ_TIMEOUT_MS = 5_000;
const MAX_TOTAL_CONNECTIONS = 16;
const MAX_TURN_CONNECTIONS = 4;

const confirmRequestSchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    token: z.string().min(32).max(128),
    toolName: z.literal("MCP google_helper"),
    message: z.string().regex(/\S/).max(MAX_CONFIRM_UTF16_TOTAL),
    question: z.string().regex(/\S/).max(MAX_CONFIRM_UTF16_TOTAL),
  })
  .strict()
  .refine((data) => data.message.length + data.question.length <= MAX_CONFIRM_UTF16_TOTAL, {
    message: "Combined message and question exceed 4000 UTF-16 code units",
  });

export interface ExternalConfirmationRequest {
  sessionId: string;
  turnId: string;
  toolName: string;
  message: string;
  question: string;
}

export interface ConfirmTurnBinding {
  readonly socketPath: string;
  readonly token: string;
  close(): void;
}

export interface ConfirmSocketServerOptions {
  homeDir: string;
  requestConfirmation: (
    req: ExternalConfirmationRequest,
    signal: AbortSignal,
  ) => Promise<"allow_once" | "deny">;
  readTimeoutMs?: number;
}

interface TurnSlot {
  readonly sessionId: string;
  readonly turnId: string;
  readonly token: string;
  readonly sockets: Set<Socket>;
  readonly controllers: Set<AbortController>;
  closed: boolean;
}

/**
 * Unix domain socket path for local one-time confirmation cards.
 * Falls back to a hashed path under `/tmp` when `homeDir` would exceed `sockaddr_un.sun_path`.
 */
export function confirmSocketPath(homeDir: string): string {
  const inside = join(resolve(homeDir), "run", "confirm.sock");
  if (Buffer.byteLength(inside) <= MAX_UNIX_SOCKET_BYTES) return inside;
  const tag = createHash("sha256").update(resolve(homeDir)).digest("hex").slice(0, 12);
  return join("/tmp", `gomsoon-${tag}`, "confirm.sock");
}

function timingSafeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Rejects JSON objects with duplicate top-level property names so an attacker cannot smuggle
 * two values for the same key past parsers that take the first or last entry.
 */
function hasDuplicateTopLevelKeys(raw: string): boolean {
  let i = 0;
  const n = raw.length;
  const skipWs = () => {
    while (i < n && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n")) i++;
  };
  const readString = (): string | null => {
    if (raw[i] !== '"') return null;
    const start = i;
    i++;
    while (i < n) {
      const ch = raw[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        try {
          return JSON.parse(raw.slice(start, i)) as string;
        } catch {
          return null;
        }
      }
      i++;
    }
    return null;
  };
  const skipValue = (): boolean => {
    skipWs();
    if (i >= n) return false;
    const ch = raw[i];
    if (ch === '"') return readString() !== null;
    if (ch === "{" || ch === "[") {
      const open = ch;
      const close = ch === "{" ? "}" : "]";
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        if (raw[i] === '"') {
          if (readString() === null) return false;
          continue;
        }
        if (raw[i] === open) depth++;
        else if (raw[i] === close) depth--;
        i++;
      }
      return depth === 0;
    }
    while (i < n && raw[i] !== "," && raw[i] !== "}" && raw[i] !== "]" && !/\s/.test(raw[i]!)) {
      i++;
    }
    return true;
  };

  skipWs();
  if (raw[i] !== "{") return true;
  i++;
  skipWs();
  if (raw[i] === "}") return false;

  const seen = new Set<string>();
  while (i < n) {
    skipWs();
    const key = readString();
    if (key === null) return true;
    if (seen.has(key)) return true;
    seen.add(key);
    skipWs();
    if (raw[i] !== ":") return true;
    i++;
    if (!skipValue()) return true;
    skipWs();
    if (raw[i] === ",") {
      i++;
      continue;
    }
    if (raw[i] === "}") return false;
    return true;
  }
  return true;
}

/**
 * Owner-only Unix domain socket server that lets a local helper running inside an active turn
 * request a native one-time confirmation card when its host CLI does not forward MCP elicitations.
 */
export class ConfirmSocketServer {
  readonly socketPath: string;
  private readonly ownsFallbackDir: boolean;
  private readonly requestConfirmation: ConfirmSocketServerOptions["requestConfirmation"];
  private readonly readTimeoutMs: number;
  private readonly slotsBySession = new Map<string, Set<TurnSlot>>();
  private readonly openSockets = new Set<Socket>();
  private server: Server | null = null;
  private closed = false;

  constructor(options: ConfirmSocketServerOptions) {
    this.socketPath = confirmSocketPath(options.homeDir);
    this.ownsFallbackDir = this.socketPath !== join(resolve(options.homeDir), "run", "confirm.sock");
    this.requestConfirmation = options.requestConfirmation;
    this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  }

  async start(): Promise<void> {
    if (this.server || this.closed) return;
    const dir = dirname(this.socketPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      const dirInfo = await lstat(dir);
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (
        dirInfo.isSymbolicLink() ||
        !dirInfo.isDirectory() ||
        (uid !== null && dirInfo.uid !== uid)
      ) {
        throw new Error(`Refusing insecure confirmation socket directory: ${dir}`);
      }
      await chmod(dir, 0o700);
      const verified = await lstat(dir);
      if (
        verified.isSymbolicLink() ||
        !verified.isDirectory() ||
        (uid !== null && verified.uid !== uid) ||
        (verified.mode & 0o077) !== 0
      ) {
        throw new Error(`Confirmation socket directory is not owner-only 0700: ${dir}`);
      }
    }
    await rm(this.socketPath, { force: true });

    const server = createServer((socket) => this.handleSocket(socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.socketPath, () => {
        server.removeListener("error", rejectListen);
        resolveListen();
      });
    });
    try {
      if (process.platform !== "win32") {
        await chmod(this.socketPath, 0o600);
      }
    } catch (err) {
      server.close();
      await rm(this.socketPath, { force: true }).catch(() => undefined);
      throw err;
    }
    if (this.closed) {
      server.close();
      await rm(this.socketPath, { force: true });
      return;
    }
    this.server = server;
  }

  bindTurn(sessionId: string, turnId: string): ConfirmTurnBinding {
    const token = randomBytes(32).toString("hex");
    const slot: TurnSlot = {
      sessionId,
      turnId,
      token,
      sockets: new Set(),
      controllers: new Set(),
      closed: false,
    };
    let set = this.slotsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.slotsBySession.set(sessionId, set);
    }
    set.add(slot);

    return {
      socketPath: this.socketPath,
      token,
      close: () => this.closeSlot(slot),
    };
  }

  private closeSlot(slot: TurnSlot): void {
    if (slot.closed) return;
    slot.closed = true;
    const set = this.slotsBySession.get(slot.sessionId);
    if (set) {
      set.delete(slot);
      if (set.size === 0) this.slotsBySession.delete(slot.sessionId);
    }
    for (const controller of slot.controllers) controller.abort();
    slot.controllers.clear();
    for (const socket of slot.sockets) socket.destroy();
    slot.sockets.clear();
  }

  private findSlot(sessionId: string, token: string): TurnSlot | null {
    const set = this.slotsBySession.get(sessionId);
    if (!set) return null;
    for (const slot of set) {
      if (!slot.closed && timingSafeTokenMatch(slot.token, token)) {
        return slot;
      }
    }
    return null;
  }

  private handleSocket(socket: Socket): void {
    if (this.closed || this.openSockets.size >= MAX_TOTAL_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.openSockets.add(socket);

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let handled = false;
    let activeSlot: TurnSlot | null = null;
    let activeController: AbortController | null = null;

    const readTimer = setTimeout(() => {
      if (!handled) socket.destroy();
    }, this.readTimeoutMs);
    readTimer.unref();

    const cleanup = () => {
      clearTimeout(readTimer);
      this.openSockets.delete(socket);
      if (activeSlot) {
        activeSlot.sockets.delete(socket);
      }
      if (activeController) {
        activeSlot?.controllers.delete(activeController);
        activeController.abort();
        activeController = null;
      }
    };

    socket.once("close", cleanup);
    socket.once("error", () => {
      cleanup();
      socket.destroy();
    });

    socket.on("data", (chunk: Buffer) => {
      if (handled) {
        // One request per connection; trailing bytes invalidate the pending prompt.
        cleanup();
        socket.destroy();
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      chunks.push(chunk);
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex === -1) return;

      handled = true;
      clearTimeout(readTimer);
      const full = Buffer.concat(chunks, totalBytes);
      const end = full.indexOf(0x0a);
      if (end !== full.length - 1) {
        // Refuse anything after the single newline-terminated request.
        socket.destroy();
        return;
      }
      const line = full.subarray(0, end).toString("utf8");
      if (hasDuplicateTopLevelKeys(line)) {
        socket.destroy();
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      const parsed = confirmRequestSchema.safeParse(parsedJson);
      if (!parsed.success) {
        socket.destroy();
        return;
      }
      const slot = this.findSlot(parsed.data.sessionId, parsed.data.token);
      if (!slot || slot.sockets.size >= MAX_TURN_CONNECTIONS) {
        socket.destroy();
        return;
      }

      const controller = new AbortController();
      activeSlot = slot;
      activeController = controller;
      slot.sockets.add(socket);
      slot.controllers.add(controller);

      void this.requestConfirmation(
        {
          sessionId: slot.sessionId,
          turnId: slot.turnId,
          toolName: parsed.data.toolName,
          message: parsed.data.message,
          question: parsed.data.question,
        },
        controller.signal,
      )
        .then((decision) => {
          slot.controllers.delete(controller);
          if (activeController === controller) activeController = null;
          if (this.closed || slot.closed || controller.signal.aborted || socket.destroyed) return;
          const answer = decision === "allow_once" ? "allow" : "deny";
          socket.end(JSON.stringify({ answer }) + "\n");
        })
        .catch(() => {
          slot.controllers.delete(controller);
          if (activeController === controller) activeController = null;
          if (!socket.destroyed) socket.destroy();
        });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const set of [...this.slotsBySession.values()]) {
      for (const slot of [...set]) this.closeSlot(slot);
    }
    this.slotsBySession.clear();
    for (const socket of [...this.openSockets]) socket.destroy();
    this.openSockets.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    await rm(this.socketPath, { force: true });
    if (this.ownsFallbackDir) {
      await rmdir(dirname(this.socketPath)).catch(() => undefined);
    }
  }
}
