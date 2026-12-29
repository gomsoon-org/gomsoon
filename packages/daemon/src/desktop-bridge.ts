/**
 * Owner-only local Unix socket bridge between a detached Gomsoon daemon and the
 * desktop app. Kept off the HTTP API and phone relay so remote devices never
 * reach desktop-only controls or shared project owner endpoints.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import type { Actor, TeamApprovalTarget, TeamEvent, TeamResponse, TeamTyping } from "@gomsoon/protocol";
import type { LoginItemHost } from "./login-item.js";
import type { Notification, NotificationDelivery, NotificationSender } from "./notifications/types.js";
import type { OwnerDesk } from "./team/commands.js";
import type { Download } from "./team/download.js";
import { TeamError } from "./team/journal.js";
import type { Frames } from "./team/wire.js";
import type { Shared, SharedReply, SharedUpdate } from "./shared-projects/wiring.js";

const MAX_SOCKET_PATH = 103;
const RPC_TIMEOUT_MS = 10_000;

export interface DaemonRuntimeInfo {
  pid: number;
  host: string;
  port: number;
  appVersion: string;
  managedByDesktop: boolean;
  teamUnlocked?: boolean;
  desktopSocket: string;
  startedAt: string;
}

export interface LoginItemReading {
  openAtLogin: boolean;
  needsApproval: boolean;
}

export interface DesktopBridgeHost {
  notificationSender: NotificationSender;
  userIsHere: () => boolean;
  loginItem: LoginItemHost;
  sharedUpdate(update: SharedUpdate): void;
  sharedNotify(title: string, body: string, target?: TeamApprovalTarget): void;
  /** Internal wiring used by startDesktopBridge. */
  _attach(
    sendReq: ((method: string, params?: unknown) => Promise<unknown>) | undefined,
    sendEvent?: (event: string, data: unknown) => void,
  ): void;
  _setUserActive(active: boolean): void;
  _opened(id: string): void;
}

export interface BridgeableDaemon {
  reconnectRelayNow(): void;
  userLeftMac(): void;
  team: {
    serve(actor: Actor, channel: Frames): () => void;
    owner: OwnerDesk;
    connectOwner(
      share: string,
      listener: (message: TeamEvent | TeamTyping | TeamResponse) => void,
    ): Promise<{ send(request: unknown): void | Promise<void>; close(): void }>;
  };
}

export interface DesktopBridgeServer {
  socketPath: string;
  close(): Promise<void>;
}

export interface DesktopBridgeClientHandlers {
  sendNotification?: (notification: Notification, opened: () => void) => Promise<NotificationDelivery>;
  readLoginItem?: () => LoginItemReading | undefined | Promise<LoginItemReading | undefined>;
  writeLoginItem?: (openAtLogin: boolean) => LoginItemReading | undefined | Promise<LoginItemReading | undefined>;
}

export type RemoteOwnerDesk = Omit<OwnerDesk, "shares" | "cancelStart"> & {
  shares(): Promise<ReturnType<OwnerDesk["shares"]>>;
  cancelStart(request: string): Promise<boolean>;
};

export interface DesktopBridgeClient {
  info: DaemonRuntimeInfo;
  port: number;
  host: string;
  reconnectRelayNow(): Promise<void>;
  userLeftMac(): Promise<void>;
  setUserActive(active: boolean): Promise<void>;
  shutdown(): Promise<void>;
  disconnect(): void;
  onClose(listener: () => void): () => void;
  shared: {
    handle(message: unknown, savePath?: string): Promise<SharedReply>;
    wake(): void;
    openLink(url: string): void;
    onUpdate(listener: (update: SharedUpdate) => void): () => void;
    onNotify(listener: (title: string, body: string, target?: TeamApprovalTarget) => void): () => void;
  };
  team: {
    serve(actor: Actor, channel: Frames): () => void;
    owner: RemoteOwnerDesk;
    connectOwner(
      share: string,
      listener: (message: TeamEvent | TeamTyping | TeamResponse) => void,
    ): Promise<{ send(request: unknown): Promise<void>; close(): void }>;
  };
}

type WireMessage =
  | { t: "req"; id: string; method: string; params?: unknown }
  | { t: "res"; id: string; ok: true; result?: unknown }
  | { t: "res"; id: string; ok: false; error: string; code?: string }
  | { t: "ev"; event: string; data?: unknown };

export function runtimeInfoPath(homeDir: string): string {
  return join(resolve(homeDir), "daemon.json");
}

export function desktopSocketPath(homeDir: string): string {
  const inside = join(resolve(homeDir), "desktop.sock");
  if (Buffer.byteLength(inside) <= MAX_SOCKET_PATH) return inside;
  const name = createHash("sha256").update(resolve(homeDir)).digest("hex").slice(0, 16);
  return join("/tmp", `gomsoon-${name}`, "desktop.sock");
}

export async function readRuntimeInfo(homeDir: string): Promise<DaemonRuntimeInfo | null> {
  try {
    const raw = JSON.parse(await readFile(runtimeInfoPath(homeDir), "utf8")) as Partial<DaemonRuntimeInfo> | null;
    if (
      !raw ||
      typeof raw.pid !== "number" ||
      typeof raw.host !== "string" ||
      typeof raw.port !== "number" ||
      typeof raw.appVersion !== "string" ||
      typeof raw.managedByDesktop !== "boolean" ||
      (raw.teamUnlocked !== undefined && typeof raw.teamUnlocked !== "boolean") ||
      typeof raw.desktopSocket !== "string" ||
      typeof raw.startedAt !== "string"
    ) {
      return null;
    }
    return raw as DaemonRuntimeInfo;
  } catch {
    return null;
  }
}

export async function writeRuntimeInfo(homeDir: string, info: DaemonRuntimeInfo): Promise<void> {
  await mkdir(homeDir, { recursive: true });
  const target = runtimeInfoPath(homeDir);
  const temp = `${target}.tmp.${process.pid}.${randomUUID()}`;
  await writeFile(temp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, target);
}

export async function removeRuntimeInfo(homeDir: string, pid?: number): Promise<void> {
  if (pid !== undefined) {
    const current = await readRuntimeInfo(homeDir);
    if (!current || current.pid !== pid) return;
  }
  await rm(runtimeInfoPath(homeDir), { force: true });
}

class RpcPeer {
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();
  private buffer = "";
  private closed = false;

  constructor(
    private readonly socket: Socket,
    private readonly onRequest: (method: string, params: unknown) => Promise<unknown>,
    private readonly onEvent: (event: string, data: unknown) => void,
    private readonly onClosed: () => void,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.consume(chunk));
    socket.on("close", () => this.handleClose());
    socket.on("error", () => this.handleClose());
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let msg: WireMessage;
      try {
        msg = JSON.parse(line) as WireMessage;
      } catch {
        continue;
      }
      if (msg.t === "req") {
        void this.handleRequest(msg.id, msg.method, msg.params);
      } else if (msg.t === "res") {
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(msg.code ? new TeamError(msg.code as ConstructorParameters<typeof TeamError>[0]) : new Error(msg.error));
      } else if (msg.t === "ev") {
        this.onEvent(msg.event, msg.data);
      }
    }
  }

  private async handleRequest(id: string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.onRequest(method, params);
      this.write({ t: "res", id, ok: true, result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof TeamError ? error.code : undefined;
      this.write({ t: "res", id, ok: false, error: message, ...(code ? { code } : {}) });
    }
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Desktop bridge disconnected"));
      this.pending.delete(id);
    }
    this.onClosed();
  }

  write(message: WireMessage): void {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params?: unknown, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
    if (this.closed || this.socket.destroyed) {
      return Promise.reject(new Error("Desktop bridge disconnected"));
    }
    const id = randomUUID();
    return new Promise((resolvePromise, rejectPromise) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          rejectPromise(new Error(`Desktop bridge request timed out: ${method}`));
        }, timeoutMs);
        timer.unref();
      }
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.write({ t: "req", id, method, params });
    });
  }

  event(event: string, data?: unknown): void {
    this.write({ t: "ev", event, data });
  }

  close(): void {
    if (!this.socket.destroyed) this.socket.destroy();
  }
}

export function createDesktopBridgeHost(): DesktopBridgeHost {
  let sendReq: ((method: string, params?: unknown) => Promise<unknown>) | undefined;
  let sendEvent: ((event: string, data: unknown) => void) | undefined;
  let userActive = false;

  // Match the desktop retention limit. Only callbacks stay here, never notification bodies.
  const clicks = new Map<string, () => void>();
  const notificationSender: NotificationSender = {
    async send(notification, opened): Promise<NotificationDelivery> {
      if (!sendReq) return { sent: false, reason: "desktop_disconnected" };
      try {
        if (opened) {
          clicks.set(notification.id, opened);
          if (clicks.size > 100) clicks.delete(clicks.keys().next().value!);
        }
        const res = (await sendReq("desktop.notification.send", notification)) as NotificationDelivery | undefined;
        return res && typeof res.sent === "boolean" ? res : { sent: false, reason: "desktop_unavailable" };
      } catch {
        return { sent: false, reason: "desktop_disconnected" };
      }
    },
  };

  const loginItem: LoginItemHost = {
    async read() {
      if (!sendReq) return undefined;
      try {
        const res = (await sendReq("desktop.loginItem.read")) as LoginItemReading | null | undefined;
        return res ?? undefined;
      } catch {
        return undefined;
      }
    },
    async write(openAtLogin: boolean) {
      if (!sendReq) return undefined;
      const res = (await sendReq("desktop.loginItem.write", { openAtLogin })) as LoginItemReading | null | undefined;
      return res ?? undefined;
    },
  };

  return {
    notificationSender,
    userIsHere: () => !!sendReq && userActive,
    loginItem,
    sharedUpdate: (update) => sendEvent?.("shared.update", update),
    sharedNotify: (title, body, target) => sendEvent?.("shared.notify", { title, body, target }),
    _attach(next, events) {
      clicks.clear();
      sendReq = next;
      sendEvent = events;
      if (!next) userActive = false;
    },
    _opened(id) {
      const opened = clicks.get(id);
      clicks.delete(id);
      opened?.();
    },
    _setUserActive(active: boolean) {
      userActive = active;
    },
  };
}

export async function startDesktopBridge(options: {
  socketPath: string;
  info: DaemonRuntimeInfo;
  host: DesktopBridgeHost;
  daemon: BridgeableDaemon;
  shared?: Shared;
  onShutdown: () => void;
}): Promise<DesktopBridgeServer> {
  const { socketPath, info, host, daemon, shared, onShutdown } = options;
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  await chmod(dirname(socketPath), 0o700).catch(() => undefined);
  await rm(socketPath, { force: true });

  let activePeer: { peer: RpcPeer; cleanup: () => void } | undefined;

  const stopDestination = daemon.team.owner.onDestination((share, message) => {
    activePeer?.peer.event("team.owner.destination", { share, message });
  });

  const server: Server = createServer((socket) => {
    // Replace any stale desktop client cleanly.
    if (activePeer) {
      const previous = activePeer;
      activePeer = undefined;
      host._attach(undefined);
      previous.cleanup();
      previous.peer.close();
    }

    const ownerConns = new Map<string, { send(request: unknown): void | Promise<void>; close(): void }>();
    const serveStops = new Map<string, { stop: () => void; deliver: (frame: Uint8Array) => void }>();
    const fileIterators = new Map<string, AsyncIterator<Uint8Array>>();
    let peerClosed = false;

    const cleanupPeerResources = () => {
      peerClosed = true;
      for (const conn of ownerConns.values()) conn.close();
      ownerConns.clear();
      for (const entry of serveStops.values()) entry.stop();
      serveStops.clear();
      for (const iter of fileIterators.values()) void iter.return?.();
      fileIterators.clear();
    };

    const peer = new RpcPeer(
      socket,
      async (method, params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        switch (method) {
          case "desktop.notification.opened":
            if (typeof p["id"] === "string") host._opened(p["id"]);
            return { ok: true };
          case "daemon.info":
            return info;
          case "daemon.shutdown":
            setImmediate(() => onShutdown());
            return { ok: true };
          case "power.wake":
            daemon.reconnectRelayNow();
            return { ok: true };
          case "power.userLeft":
            daemon.userLeftMac();
            return { ok: true };
          case "power.idle":
            host._setUserActive(Boolean(p["active"]));
            return { ok: true };
          case "shared.handle":
            if (!shared) return { ok: false, code: "unsupported" };
            return shared.handle(p["message"], typeof p["savePath"] === "string" ? p["savePath"] : undefined);
          case "team.owner.shares":
            return daemon.team.owner.shares();
          case "team.owner.claims":
            return daemon.team.owner.claims(String(p["share"]));
          case "team.owner.held":
            return daemon.team.owner.held(String(p["share"]));
          case "team.owner.discard":
            await daemon.team.owner.discard(String(p["share"]), String(p["change"]), Number(p["revision"]));
            return { ok: true };
          case "team.owner.destinations":
            return daemon.team.owner.destinations(String(p["share"]));
          case "team.owner.cancelStart":
            return daemon.team.owner.cancelStart(String(p["request"]));
          case "team.owner.request":
            return daemon.team.owner.request(p["message"]);
          case "team.owner.file.open": {
            const download: Download = await daemon.team.owner.file(
              String(p["share"]),
              String(p["action"]),
              p["body"],
            );
            const iter = download.chunks()[Symbol.asyncIterator]();
            if (peerClosed) {
              await iter.return?.();
              throw new Error("Desktop bridge disconnected");
            }
            const fileId = randomUUID();
            fileIterators.set(fileId, iter);
            return { fileId, size: download.size, revision: download.revision };
          }
          case "team.owner.file.next": {
            const fileId = String(p["fileId"]);
            const iter = fileIterators.get(fileId);
            if (!iter) return { done: true };
            const step = await iter.next();
            if (step.done) {
              fileIterators.delete(fileId);
              return { done: true };
            }
            return { done: false, chunk: Buffer.from(step.value).toString("base64") };
          }
          case "team.owner.file.close": {
            const fileId = String(p["fileId"]);
            const iter = fileIterators.get(fileId);
            fileIterators.delete(fileId);
            await iter?.return?.();
            return { ok: true };
          }
          case "team.owner.connect": {
            const connId = typeof p["connId"] === "string" && p["connId"] ? p["connId"] : randomUUID();
            const conn = await daemon.team.connectOwner(String(p["share"]), (message) => {
              peer.event("team.owner.msg", { connId, message });
            });
            if (peerClosed) {
              conn.close();
              throw new Error("Desktop bridge disconnected");
            }
            ownerConns.set(connId, conn);
            return { connId };
          }
          case "team.owner.send": {
            const conn = ownerConns.get(String(p["connId"]));
            if (!conn) throw new TeamError("not_found");
            await conn.send(p["request"]);
            return { ok: true };
          }
          case "team.owner.close": {
            const connId = String(p["connId"]);
            ownerConns.get(connId)?.close();
            ownerConns.delete(connId);
            return { ok: true };
          }
          case "team.serve.open": {
            const serveId = String(p["serveId"]);
            let frameListener: ((data: Uint8Array) => void) | undefined;
            const channel: Frames = {
              send: (data) => peer.event("team.serve.frame", { serveId, data: Buffer.from(data).toString("base64") }),
              close: () => {
                serveStops.delete(serveId);
                peer.event("team.serve.close", { serveId });
              },
              onFrame: (fn) => {
                frameListener = fn;
              },
            };
            const stop = daemon.team.serve(p["actor"] as Actor, channel);
            if (peerClosed) {
              stop();
              throw new Error("Desktop bridge disconnected");
            }
            serveStops.set(serveId, {
              stop,
              deliver: (frame) => frameListener?.(frame),
            });
            return { ok: true };
          }
          default:
            throw new Error(`Unknown desktop bridge method: ${method}`);
        }
      },
      (event, data) => {
        const d = (data ?? {}) as Record<string, unknown>;
        if (event === "shared.wake") {
          shared?.wake();
        } else if (event === "shared.openLink" && typeof d["url"] === "string") {
          shared?.openLink(d["url"]);
        } else if (event === "team.serve.frame") {
          const entry = serveStops.get(String(d["serveId"]));
          if (entry && typeof d["data"] === "string") {
            entry.deliver(Buffer.from(d["data"], "base64"));
          }
        } else if (event === "team.serve.close") {
          const serveId = String(d["serveId"]);
          const entry = serveStops.get(serveId);
          serveStops.delete(serveId);
          entry?.stop();
        }
      },
      () => {
        cleanupPeerResources();
        if (activePeer?.peer === peer) {
          activePeer = undefined;
          host._attach(undefined);
        }
      },
    );

    activePeer = { peer, cleanup: cleanupPeerResources };
    host._attach((method, params) => peer.request(method, params), (event, data) => peer.event(event, data));
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(socketPath, () => resolvePromise());
  });
  await chmod(socketPath, 0o600);
  server.unref();

  return {
    socketPath,
    async close() {
      stopDestination();
      if (activePeer) {
        const current = activePeer;
        activePeer = undefined;
        host._attach(undefined);
        current.cleanup();
        current.peer.close();
      }
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      await rm(socketPath, { force: true });
    },
  };
}

export async function connectDesktopBridge(
  socketPath: string,
  handlers: DesktopBridgeClientHandlers,
): Promise<DesktopBridgeClient> {
  const socket = await new Promise<Socket>((resolvePromise, rejectPromise) => {
    const conn = connect(socketPath);
    conn.once("connect", () => resolvePromise(conn));
    conn.once("error", rejectPromise);
  });

  const closeListeners = new Set<() => void>();
  const updateListeners = new Set<(update: SharedUpdate) => void>();
  const notifyListeners = new Set<(title: string, body: string, target?: TeamApprovalTarget) => void>();
  const destinationListeners = new Set<(share: string, message: TeamResponse) => void>();
  const ownerListeners = new Map<string, (message: TeamEvent | TeamTyping | TeamResponse) => void>();
  const serveChannels = new Map<string, Frames>();

  const peer = new RpcPeer(
    socket,
    async (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      switch (method) {
        case "desktop.notification.send": {
          const notification = params as Notification;
          return handlers.sendNotification?.(notification, () => {
            void peer.request("desktop.notification.opened", { id: notification.id }).catch(() => undefined);
          }) ?? { sent: false };
        }
        case "desktop.loginItem.read":
          return handlers.readLoginItem ? (await handlers.readLoginItem()) ?? null : null;
        case "desktop.loginItem.write":
          return handlers.writeLoginItem ? (await handlers.writeLoginItem(Boolean(p["openAtLogin"]))) ?? null : null;
        default:
          throw new Error(`Unknown desktop client method: ${method}`);
      }
    },
    (event, data) => {
      const d = (data ?? {}) as Record<string, unknown>;
      if (event === "shared.update") {
        for (const fn of [...updateListeners]) fn(data as SharedUpdate);
      } else if (event === "shared.notify") {
        for (const fn of [...notifyListeners]) fn(String(d["title"]), String(d["body"]), d["target"] as TeamApprovalTarget | undefined);
      } else if (event === "team.owner.destination") {
        for (const fn of [...destinationListeners]) {
          fn(String(d["share"]), d["message"] as TeamResponse);
        }
      } else if (event === "team.owner.msg") {
        ownerListeners.get(String(d["connId"]))?.(d["message"] as TeamEvent | TeamTyping | TeamResponse);
      } else if (event === "team.serve.frame") {
        const ch = serveChannels.get(String(d["serveId"]));
        if (ch && typeof d["data"] === "string") {
          ch.send(Buffer.from(d["data"], "base64"));
        }
      } else if (event === "team.serve.close") {
        const serveId = String(d["serveId"]);
        const ch = serveChannels.get(serveId);
        serveChannels.delete(serveId);
        ch?.close();
      }
    },
    () => {
      for (const ch of serveChannels.values()) ch.close();
      serveChannels.clear();
      ownerListeners.clear();
      updateListeners.clear();
      notifyListeners.clear();
      for (const fn of [...closeListeners]) fn();
    },
  );

  let info: DaemonRuntimeInfo;
  try {
    info = (await peer.request("daemon.info")) as DaemonRuntimeInfo;
  } catch (error) {
    peer.close();
    throw error;
  }

  const owner: RemoteOwnerDesk = {
    shares: () => peer.request("team.owner.shares") as Promise<ReturnType<OwnerDesk["shares"]>>,
    claims: (share) => peer.request("team.owner.claims", { share }) as ReturnType<OwnerDesk["claims"]>,
    held: (share) => peer.request("team.owner.held", { share }) as ReturnType<OwnerDesk["held"]>,
    discard: async (share, change, revision) => {
      await peer.request("team.owner.discard", { share, change, revision });
    },
    destinations: (share) =>
      peer.request("team.owner.destinations", { share }) as ReturnType<OwnerDesk["destinations"]>,
    cancelStart: (request) => peer.request("team.owner.cancelStart", { request }) as Promise<boolean>,
    request: (message) => peer.request("team.owner.request", { message }, 0) as ReturnType<OwnerDesk["request"]>,
    async file(share, action, body) {
      const { fileId, size, revision } = (await peer.request("team.owner.file.open", { share, action, body }, 0)) as {
        fileId: string;
        size: number;
        revision: number;
      };
      return {
        size,
        revision,
        async *chunks() {
          try {
            for (;;) {
              const step = (await peer.request("team.owner.file.next", { fileId }, 0)) as
                | { done: true }
                | { done: false; chunk: string };
              if (step.done) return;
              yield Buffer.from(step.chunk, "base64");
            }
          } finally {
            void peer.request("team.owner.file.close", { fileId }).catch(() => undefined);
          }
        },
      };
    },
    onDestination: (listener) => {
      destinationListeners.add(listener);
      return () => void destinationListeners.delete(listener);
    },
  };

  return {
    info,
    port: info.port,
    host: info.host,
    reconnectRelayNow: async () => {
      await peer.request("power.wake");
    },
    userLeftMac: async () => {
      await peer.request("power.userLeft");
    },
    setUserActive: async (active: boolean) => {
      await peer.request("power.idle", { active });
    },
    shutdown: async () => {
      await peer.request("daemon.shutdown");
    },
    disconnect: () => peer.close(),
    onClose: (listener) => {
      closeListeners.add(listener);
      return () => void closeListeners.delete(listener);
    },
    shared: {
      // Joining can wait for a human to approve it. A disconnect still rejects the request.
      handle: (message, savePath) => peer.request("shared.handle", { message, savePath }, 0) as Promise<SharedReply>,
      wake: () => peer.event("shared.wake"),
      openLink: (url) => peer.event("shared.openLink", { url }),
      onUpdate: (listener) => {
        updateListeners.add(listener);
        return () => void updateListeners.delete(listener);
      },
      onNotify: (listener) => {
        notifyListeners.add(listener);
        return () => void notifyListeners.delete(listener);
      },
    },
    team: {
      owner,
      async connectOwner(share, listener) {
        const connId = randomUUID();
        ownerListeners.set(connId, listener);
        try {
          await peer.request("team.owner.connect", { share, connId }, 0);
        } catch (error) {
          ownerListeners.delete(connId);
          throw error;
        }
        return {
          send: async (request) => {
            await peer.request("team.owner.send", { connId, request }, 0);
          },
          close: () => {
            ownerListeners.delete(connId);
            void peer.request("team.owner.close", { connId }).catch(() => undefined);
          },
        };
      },
      serve(actor, channel) {
        const serveId = randomUUID();
        serveChannels.set(serveId, channel);
        channel.onFrame((data) => {
          peer.event("team.serve.frame", { serveId, data: Buffer.from(data).toString("base64") });
        });
        void peer.request("team.serve.open", { serveId, actor }).catch(() => {
          serveChannels.delete(serveId);
          channel.close();
        });
        return () => {
          if (!serveChannels.delete(serveId)) return;
          peer.event("team.serve.close", { serveId });
        };
      },
    },
  };
}
