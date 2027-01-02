import {
  ChatFrameReader,
  DAEMON_KEY_FINGERPRINT_PATTERN,
  MAX_RELAY_WIRE_BYTES,
  RELAY_ROUTE_ID_PATTERN,
  RemoteServerFrameSchema,
  normalizeRelayWebSocketBaseUrl,
  parsePairingUri,
  type RemoteServerFrame,
  type RpcMethod,
  type WsClientMessage,
} from "@gomsoon/protocol";
import {
  computePublicKeyFingerprint,
  openClientSecureChannel,
  type SecureChannel,
  type Transport,
  type TransportMessage,
} from "@gomsoon/relay/e2ee";
import { clearRemoteSnapshot } from "./remote-cache";

export const REMOTE_HOST_STORAGE_KEY = "gomsoon.remoteHost.v1";

export type RemoteConnectionPhase = "offline" | "connecting" | "connected";

const LOCAL_ONLY_PATH_PREFIXES = [
  "/api/accounts",
  "/api/config",
  "/api/custom-agents",
  "/api/profiles",
  "/api/pairing",
  "/api/relay",
  "/api/login-item",
];

// Everything else, such as account or daemon config updates, describes this Mac and must not come
// from another machine.
const REMOTE_MESSAGE_TYPES = new Set([
  "hello",
  "sessions_updated",
  "sidebar_state_updated",
  "terminals_updated",
  "terminal_snapshot",
  "terminal_output",
  "terminal_exit",
  "terminal_size",
  "chat_unreadable",
  "chat_session_deleted",
  "chat_session_updated",
  "chat_turn_delta",
  "chat_context_updated",
  "chat_tool_call",
  "chat_thought",
  "chat_plan",
  "chat_permission_requested",
  "chat_permission_resolved",
  "chat_loop_paused",
  "chat_loop_resolved",
  "chat_turn_finished",
  "schedules_updated",
  "plugins_updated",
  "plugin_event",
]);

/** Fields of the local hello that must not be filled in by another machine. */
const LOCAL_ONLY_MESSAGE_KEYS = ["accounts", "onboardingSessions", "pairedDevices"];

const LIVENESS_CHECK_INTERVAL_MS = 10_000;
const QUIET_BEFORE_PROBE_MS = 20_000;
/** How many timeouts in a row a request may wait while other messages keep arriving. */
const MAX_RPC_TIMEOUT_WINDOWS = 4;

/** Returns true when a daemon API path is strictly local-only and must never be sent over remote E2EE RPC. */
export function isLocalOnlyDaemonPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return true;
  }
  let pathname: string;
  try {
    const url = new URL(trimmed, "http://127.0.0.1");
    if (url.origin !== "http://127.0.0.1") return true;
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return true;
  }
  const normalized = pathname.replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase() || "/";
  return LOCAL_ONLY_PATH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

export interface StoredRemoteHost {
  hostName: string;
  relayUrl: string;
  routeId: string;
  daemonPublicKey: string;
  keyFingerprint: string;
  deviceId: string;
  deviceName: string;
  deviceToken: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface RemoteClientCallbacks {
  onStatusChange?: (connected: boolean) => void;
  onPhaseChange?: (phase: RemoteConnectionPhase) => void;
  /** Session, chat, terminal, and sidebar messages from the paired Mac. */
  onDaemonMessage?: (message: Record<string, unknown>) => void;
  onHostChange?: (host: StoredRemoteHost | null) => void;
}

export interface RemoteRelayClientOptions {
  storage?: StorageLike | null;
  createTransport?: (wsUrl: string) => Promise<Transport>;
  rpcTimeoutMs?: number;
}

export function parseStoredRemoteHost(raw: string | null): StoredRemoteHost | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj["hostName"] !== "string" ||
      obj["hostName"].length === 0 ||
      typeof obj["relayUrl"] !== "string" ||
      typeof obj["routeId"] !== "string" ||
      !RELAY_ROUTE_ID_PATTERN.test(obj["routeId"]) ||
      typeof obj["daemonPublicKey"] !== "string" ||
      obj["daemonPublicKey"].length === 0 ||
      typeof obj["keyFingerprint"] !== "string" ||
      !DAEMON_KEY_FINGERPRINT_PATTERN.test(obj["keyFingerprint"]) ||
      typeof obj["deviceId"] !== "string" ||
      obj["deviceId"].length === 0 ||
      typeof obj["deviceName"] !== "string" ||
      obj["deviceName"].length === 0 ||
      typeof obj["deviceToken"] !== "string" ||
      obj["deviceToken"].length === 0
    ) {
      return null;
    }
    const relayUrl = normalizeRelayWebSocketBaseUrl(obj["relayUrl"]);
    return {
      hostName: obj["hostName"],
      relayUrl,
      routeId: obj["routeId"],
      daemonPublicKey: obj["daemonPublicKey"],
      keyFingerprint: obj["keyFingerprint"],
      deviceId: obj["deviceId"],
      deviceName: obj["deviceName"],
      deviceToken: obj["deviceToken"],
    };
  } catch {
    return null;
  }
}

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined" || !window.localStorage) return null;
  return window.localStorage;
}

// A class rather than an object literal on purpose: Rollup treats the literal's `onmessage: null` as
// constant and removes every `transport.onmessage?.()` call from the production bundle.
class BrowserWebSocketTransport implements Transport {
  onmessage: Transport["onmessage"] = null;
  onclose: Transport["onclose"] = null;
  onerror: Transport["onerror"] = null;

  constructor(private readonly ws: WebSocket) {}

  send(data: Parameters<Transport["send"]>[0]): void {
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Remote relay socket is not open");
    }
    this.ws.send(data);
  }

  close(code?: number, reason?: string): void {
    if (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING) {
      return;
    }
    const safeCode =
      code === undefined
        ? 1000
        : code === 1000 || (code >= 3000 && code <= 4999)
          ? code
          : 4000;
    this.ws.close(safeCode, reason?.slice(0, 120));
  }
}

function createBrowserWebSocketTransport(
  wsUrl: string,
  connectTimeoutMs = 10_000,
): Promise<Transport> {
  return new Promise<Transport>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";

    const transport = new BrowserWebSocketTransport(ws);

    let opened = false;
    let settled = false;
    const openTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close(4000, "connect_timeout");
      } catch {
        // ignore
      }
      reject(new Error("Timed out connecting to relay WebSocket"));
    }, connectTimeoutMs);

    ws.addEventListener("open", () => {
      if (settled) {
        ws.close(1000, "late_open");
        return;
      }
      settled = true;
      opened = true;
      clearTimeout(openTimer);
      resolve(transport);
    });
    ws.addEventListener("error", () => {
      const err = new Error("WebSocket relay connection error");
      if (!opened) {
        if (!settled) {
          settled = true;
          clearTimeout(openTimer);
          reject(err);
        }
      } else {
        transport.onerror?.(err);
      }
    });
    ws.addEventListener("close", (event) => {
      if (!opened) {
        if (!settled) {
          settled = true;
          clearTimeout(openTimer);
          reject(new Error(`WebSocket closed before open (${event.code})`));
        }
        return;
      }
      transport.onclose?.(event.code, event.reason);
    });
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        transport.onmessage?.(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        transport.onmessage?.(event.data as TransportMessage);
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          transport.onmessage?.(buf as TransportMessage);
        });
      }
    });
  });
}

function buildClientRelayUrl(relayUrl: string, routeId: string): string {
  const url = new URL(normalizeRelayWebSocketBaseUrl(relayUrl));
  url.searchParams.set("route", routeId);
  url.searchParams.set("role", "client");
  return url.toString();
}

export class RemoteRelayClient {
  private readonly storage: StorageLike | null;
  private readonly createTransport: (wsUrl: string) => Promise<Transport>;
  private readonly rpcTimeoutMs: number;

  private storedHost: StoredRemoteHost | null = null;
  private channel: SecureChannel | null = null;
  private authenticated = false;
  private phase: RemoteConnectionPhase = "offline";
  private connectPromise: Promise<void> | null = null;
  private connectPromiseEpoch = -1;
  private pairingInFlight = false;
  private sessionEpoch = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 1000;
  private rpcSeq = 0;
  private lastReceivedAt = 0;

  private readonly pendingRpcs = new Map<
    string,
    {
      resolve: (res: { status: number; body: unknown }) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private readonly listeners = new Set<RemoteClientCallbacks>();
  private pendingDaemonMessages: Record<string, unknown>[] = [];

  constructor(options: RemoteRelayClientOptions = {}) {
    this.storage = options.storage !== undefined ? options.storage : defaultStorage();
    this.createTransport = options.createTransport ?? createBrowserWebSocketTransport;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.storedHost = parseStoredRemoteHost(
      this.storage?.getItem(REMOTE_HOST_STORAGE_KEY) ?? null,
    );
    this.phase = this.storedHost ? "connecting" : "offline";
    this.attachBrowserWakeListeners();
  }

  private attachBrowserWakeListeners(): void {
    if (typeof window === "undefined") return;
    const handleResume = () => {
      if (!this.storedHost) return;
      if (!this.isConnected()) {
        this.clearReconnect();
        this.reconnectDelayMs = 1000;
        void this.connectStoredHost();
      } else {
        // Probe an existing connection on wake/online so half-open sockets are torn down promptly
        void this.probeConnectionLiveness(15_000);
      }
    };
    window.addEventListener("online", handleResume);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          handleResume();
        }
      });
      // A mobile network can drop a connection without closing the socket. Without this check the
      // chat would look live while nothing arrives.
      setInterval(() => {
        const quietMs = Date.now() - this.lastReceivedAt;
        if (document.visibilityState !== "visible" || quietMs < QUIET_BEFORE_PROBE_MS) return;
        void this.probeConnectionLiveness();
      }, LIVENESS_CHECK_INTERVAL_MS);
    }
  }

  private async probeConnectionLiveness(timeoutMs = this.rpcTimeoutMs): Promise<void> {
    if (!this.isConnected()) return;
    try {
      await this.requestJson("/api/sidebar", { timeoutMs });
    } catch {
      if (this.storedHost && !this.isConnected()) {
        this.clearReconnect();
        this.reconnectDelayMs = 1000;
        void this.connectStoredHost();
      }
    }
  }

  getStoredHost(): StoredRemoteHost | null {
    return this.storedHost;
  }

  isRemoteMode(): boolean {
    return this.storedHost !== null;
  }

  isConnected(): boolean {
    return this.authenticated && this.channel !== null && this.channel.isOpen();
  }

  getConnectionPhase(): RemoteConnectionPhase {
    return this.phase;
  }

  subscribe(callbacks: RemoteClientCallbacks): () => void {
    this.listeners.add(callbacks);
    callbacks.onHostChange?.(this.storedHost);
    callbacks.onStatusChange?.(this.isConnected());
    callbacks.onPhaseChange?.(this.phase);
    if (callbacks.onDaemonMessage && this.pendingDaemonMessages.length > 0) {
      const queued = this.pendingDaemonMessages;
      this.pendingDaemonMessages = [];
      for (const msg of queued) {
        callbacks.onDaemonMessage(msg);
      }
    }
    if (this.storedHost && !this.channel && !this.connectPromise) {
      void this.connectStoredHost();
    }
    return () => {
      this.listeners.delete(callbacks);
    };
  }

  /**
   * Resolves once a lost connection is back or the Mac is unpaired. Null when nothing is lost:
   * the connection works, or the app talks to its own computer.
   */
  reconnection(): Promise<void> | null {
    if (!this.storedHost || this.isConnected()) return null;
    return new Promise((resolve) => {
      const callbacks: RemoteClientCallbacks = {
        onStatusChange: (connected) => {
          if (!connected && this.storedHost) return;
          this.listeners.delete(callbacks);
          resolve();
        },
      };
      this.listeners.add(callbacks);
    });
  }

  private setPhase(next: RemoteConnectionPhase): void {
    if (this.phase === next) return;
    this.phase = next;
    for (const cb of this.listeners) {
      cb.onPhaseChange?.(next);
    }
  }

  private emitStatus(connected: boolean): void {
    for (const cb of this.listeners) {
      cb.onStatusChange?.(connected);
    }
  }

  private emitHost(host: StoredRemoteHost | null): void {
    for (const cb of this.listeners) {
      cb.onHostChange?.(host);
    }
  }

  private failPendingRpcs(message: string): void {
    for (const [id, entry] of this.pendingRpcs.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
      this.pendingRpcs.delete(id);
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.storedHost || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 15_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectStoredHost();
    }, delay);
  }

  private handleIncomingJson(msg: Record<string, unknown>): void {
    this.lastReceivedAt = Date.now();
    if (msg["type"] === "rpc_response" && typeof msg["id"] === "string") {
      const entry = this.pendingRpcs.get(msg["id"]);
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingRpcs.delete(msg["id"]);
        entry.resolve({
          status: typeof msg["status"] === "number" ? msg["status"] : 500,
          body: msg["body"],
        });
      }
      return;
    }

    const type = msg["type"];
    if (typeof type !== "string" || !REMOTE_MESSAGE_TYPES.has(type)) return;
    for (const key of LOCAL_ONLY_MESSAGE_KEYS) delete msg[key];
    if (
      (type === "terminal_snapshot" || type === "terminal_output") &&
      typeof msg["data"] === "string" &&
      msg["data"].length > 0
    ) {
      // The daemon pauses a terminal until the text it already sent is acknowledged.
      this.sendFrame({
        type: "terminal_ack",
        terminalId: msg["terminalId"],
        chars: msg["data"].length,
      });
    }
    let delivered = false;
    for (const cb of this.listeners) {
      if (cb.onDaemonMessage) {
        cb.onDaemonMessage(msg);
        delivered = true;
      }
    }
    if (!delivered && this.pendingDaemonMessages.length < 64) {
      this.pendingDaemonMessages.push(msg);
    }
  }

  private async openEncryptedSession(params: {
    relayUrl: string;
    routeId: string;
    daemonPublicKey: string;
    authFrame: Record<string, unknown>;
  }): Promise<{
    channel: SecureChannel;
    authOk: Extract<RemoteServerFrame, { type: "auth_ok" }>;
    drainBufferedFrames: () => void;
  }> {
    const wsUrl = buildClientRelayUrl(params.relayUrl, params.routeId);
    const transport = await this.createTransport(wsUrl);

    return new Promise((resolve, reject) => {
      let settled = false;
      let chRef: SecureChannel | null = null;
      const frames = new ChatFrameReader();
      const bufferedPostAuthFrames: Record<string, unknown>[] = [];
      let committed = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        chRef?.close(4002, "auth_timeout");
        reject(new Error("Timed out waiting for encrypted pairing authentication"));
      }, 12_000);

      void openClientSecureChannel(transport, {
        daemonPublicKeyB64: params.daemonPublicKey,
        events: {
          onopen: () => {
            if (chRef) {
              void chRef.send(JSON.stringify(params.authFrame)).catch((err: unknown) => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  reject(err instanceof Error ? err : new Error(String(err)));
                }
              });
            }
          },
          onmessage: (data) => {
            if (typeof data !== "string") return;
            let parsedRaw: unknown;
            try {
              parsedRaw = JSON.parse(data) as unknown;
            } catch {
              return;
            }
            if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
              return;
            }
            const parsed = frames.read(parsedRaw as Record<string, unknown>);
            if (!parsed) {
              chRef?.close(4002, "missing_chat_base");
              return;
            }

            if (!settled) {
              const frameResult = RemoteServerFrameSchema.safeParse(parsed);
              if (!frameResult.success) {
                settled = true;
                clearTimeout(timer);
                chRef?.close(4002, "invalid_server_frame");
                reject(new Error("Received malformed authentication frame from daemon"));
                return;
              }
              if (frameResult.data.type === "auth_ok" && chRef) {
                settled = true;
                clearTimeout(timer);
                const authOk = frameResult.data;
                resolve({
                  channel: chRef,
                  authOk,
                  drainBufferedFrames: () => {
                    committed = true;
                    while (bufferedPostAuthFrames.length > 0) {
                      const nextFrame = bufferedPostAuthFrames.shift()!;
                      if (this.channel === chRef) {
                        this.handleIncomingJson(nextFrame);
                      }
                    }
                  },
                });
                return;
              }
              if (frameResult.data.type === "auth_error") {
                settled = true;
                clearTimeout(timer);
                const err = new Error(frameResult.data.message) as Error & { code?: string };
                err.code = frameResult.data.code;
                chRef?.close(4002, frameResult.data.code);
                reject(err);
                return;
              }
              return;
            }

            // Never let an uncommitted or replaced channel mutate active UI state
            if (!committed) {
              if (bufferedPostAuthFrames.length < 16) {
                bufferedPostAuthFrames.push(parsed);
              }
              return;
            }
            if (this.channel !== chRef) return;
            this.handleIncomingJson(parsed);
          },
          onclose: (code, reason) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(reason || `Encrypted relay closed (${code})`));
              return;
            }
            if (this.channel === chRef) {
              this.channel = null;
              this.authenticated = false;
              this.pendingDaemonMessages = [];
              this.failPendingRpcs("Remote relay disconnected");
              this.setPhase("offline");
              this.emitStatus(false);
              this.scheduleReconnect();
            }
          },
        },
      })
        .then((ch) => {
          chRef = ch;
          if (ch.isOpen()) {
            void ch.send(JSON.stringify(params.authFrame));
          }
        })
        .catch((err: unknown) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
    });
  }

  async pairWithOfferUri(uri: string, deviceName = "Gomsoon Client"): Promise<StoredRemoteHost> {
    if (this.pairingInFlight) {
      throw new Error("A pairing attempt is already in progress");
    }
    const offer = parsePairingUri(uri);
    const expectedFingerprint = computePublicKeyFingerprint(offer.daemonPublicKey);
    const cleanDeviceName = deviceName.trim().slice(0, 128) || "Gomsoon Client";

    this.pairingInFlight = true;
    let newChannel: SecureChannel | null = null;
    let committed = false;
    try {
      // Establish and verify the new encrypted session BEFORE tearing down any existing connection
      const { channel, authOk, drainBufferedFrames } = await this.openEncryptedSession({
        relayUrl: offer.relayUrl,
        routeId: offer.routeId,
        daemonPublicKey: offer.daemonPublicKey,
        authFrame: {
          type: "pair_redeem",
          inviteToken: offer.inviteToken,
          deviceName: cleanDeviceName,
          pagedSessions: true, chatPatches: true,
        },
      });
      newChannel = channel;

      if (!authOk.deviceToken) {
        throw new Error("Daemon did not issue a device token");
      }

      if (authOk.daemonInfo.keyFingerprint !== expectedFingerprint) {
        throw new Error("Daemon key fingerprint does not match the pairing offer public key");
      }

      const host: StoredRemoteHost = {
        hostName: authOk.daemonInfo.hostName || offer.hostName,
        relayUrl: normalizeRelayWebSocketBaseUrl(offer.relayUrl),
        routeId: offer.routeId,
        daemonPublicKey: offer.daemonPublicKey,
        keyFingerprint: expectedFingerprint,
        deviceId: authOk.device.id,
        deviceName: authOk.device.name,
        deviceToken: authOk.deviceToken,
      };

      // Atomically advance epoch, detach any stale connectPromise, and swap away from any previous channel
      this.sessionEpoch += 1;
      this.connectPromise = null;
      this.connectPromiseEpoch = -1;
      this.clearReconnect();
      const prevChannel = this.channel;
      this.channel = channel;
      this.authenticated = true;
      this.pendingDaemonMessages = [];
      if (this.storedHost?.deviceId !== host.deviceId) {
        clearRemoteSnapshot(this.storage);
      }
      this.storedHost = host;
      this.storage?.setItem(REMOTE_HOST_STORAGE_KEY, JSON.stringify(host));
      this.reconnectDelayMs = 1000;
      committed = true;
      this.failPendingRpcs("Switched to newly paired host");
      try {
        prevChannel?.close(1000, "re_pairing");
      } catch {
        // ignore
      }
      this.emitHost(host);
      this.setPhase("connected");
      this.emitStatus(true);
      drainBufferedFrames();
      return host;
    } finally {
      this.pairingInFlight = false;
      if (!committed && newChannel) {
        try {
          newChannel.close(4002, "pairing_aborted");
        } catch {
          // ignore
        }
      }
      if (!committed) {
        this.setPhase(this.isConnected() ? "connected" : "offline");
      }
    }
  }

  async connectStoredHost(): Promise<void> {
    if (this.isConnected()) return;
    if (this.connectPromise && this.connectPromiseEpoch === this.sessionEpoch) {
      return this.connectPromise;
    }
    const host = this.storedHost;
    if (!host) return;
    const attemptEpoch = this.sessionEpoch;
    const expectedFingerprint = computePublicKeyFingerprint(host.daemonPublicKey);
    this.setPhase("connecting");

    const run = (async () => {
      let openedChannel: SecureChannel | null = null;
      let committed = false;
      try {
        const { channel, authOk, drainBufferedFrames } = await this.openEncryptedSession({
          relayUrl: host.relayUrl,
          routeId: host.routeId,
          daemonPublicKey: host.daemonPublicKey,
          authFrame: {
            type: "device_auth",
            deviceToken: host.deviceToken,
            pagedSessions: true, chatPatches: true,
          },
        });
        openedChannel = channel;
        if (
          attemptEpoch !== this.sessionEpoch ||
          this.storedHost?.deviceId !== host.deviceId
        ) {
          return;
        }
        if (authOk.daemonInfo.keyFingerprint !== expectedFingerprint) {
          throw new Error("Daemon key fingerprint mismatch on reconnect");
        }
        this.channel = channel;
        this.authenticated = true;
        this.reconnectDelayMs = 1000;
        committed = true;
        this.setPhase("connected");
        this.emitStatus(true);
        drainBufferedFrames();
      } catch (err) {
        // Ignore stale reconnect errors if host changed or user re-paired in the meantime
        if (
          attemptEpoch !== this.sessionEpoch ||
          this.storedHost?.deviceId !== host.deviceId
        ) {
          return;
        }
        const code = (err as { code?: string })?.code;
        if (code === "invalid_token" || code === "revoked") {
          this.disconnectAndForget();
        } else {
          this.setPhase("offline");
          this.emitStatus(false);
          this.scheduleReconnect();
        }
      } finally {
        if (!committed && openedChannel) {
          try {
            openedChannel.close(1000, "reconnect_superseded");
          } catch {
            // ignore
          }
        }
      }
    })();

    this.connectPromise = run;
    this.connectPromiseEpoch = attemptEpoch;
    try {
      await run;
    } finally {
      if (this.connectPromise === run) {
        this.connectPromise = null;
        this.connectPromiseEpoch = -1;
      }
    }
  }

  /** Connects anew. The Mac says all it has, such as its chats, only at the start of a connection. */
  async reconnect(): Promise<void> {
    if (!this.storedHost) return;
    const previous = this.channel;
    this.channel = null;
    this.authenticated = false;
    this.pendingDaemonMessages = [];
    this.failPendingRpcs("Reconnecting to the paired Mac");
    try {
      previous?.close(1000, "restart");
    } catch {
      // Already closed.
    }
    this.setPhase("connecting");
    this.emitStatus(false);
    this.clearReconnect();
    await this.connectStoredHost();
  }

  disconnectAndForget(): void {
    this.sessionEpoch += 1;
    this.connectPromise = null;
    this.connectPromiseEpoch = -1;
    this.clearReconnect();
    const prev = this.channel;
    this.channel = null;
    this.authenticated = false;
    this.pendingDaemonMessages = [];
    this.storedHost = null;
    this.storage?.removeItem(REMOTE_HOST_STORAGE_KEY);
    clearRemoteSnapshot(this.storage);
    this.failPendingRpcs("Disconnected from remote host");
    try {
      prev?.close(1000, "user_disconnect");
    } catch {
      // ignore
    }
    this.emitHost(null);
    this.setPhase("offline");
    this.emitStatus(false);
  }

  /** Sends terminal input and control frames. Returns false while the Mac is unreachable. */
  send(message: WsClientMessage): boolean {
    return this.sendFrame(message);
  }

  private sendFrame(frame: object): boolean {
    if (!this.channel || !this.isConnected()) return false;
    void this.channel.send(JSON.stringify(frame)).catch(() => undefined);
    return true;
  }

  async requestJson<T>(
    path: string,
    init?: { method?: string; body?: string; timeoutMs?: number },
  ): Promise<T> {
    if (isLocalOnlyDaemonPath(path)) {
      throw new Error("Local-only daemon endpoints cannot be accessed in remote mode");
    }
    if (!this.storedHost) {
      throw new Error("No remote host connected");
    }
    const requestEpoch = this.sessionEpoch;
    if (!this.isConnected()) {
      await this.connectStoredHost();
    }
    if (requestEpoch !== this.sessionEpoch) {
      // Re-paired while waiting: never deliver a request meant for one host to another.
      throw new Error("The connected host changed before the request was sent");
    }
    if (!this.channel || !this.authenticated) {
      throw new Error("Remote E2EE relay is currently offline");
    }

    const id = `rpc_${++this.rpcSeq}_${Date.now()}`;
    const method = (init?.method ?? "GET").toUpperCase() as RpcMethod;
    let parsedBody: unknown = undefined;
    if (init?.body) {
      parsedBody = JSON.parse(init.body) as unknown;
    }

    const frame = JSON.stringify({
      type: "rpc_request",
      id,
      method,
      path,
      ...(parsedBody !== undefined ? { body: parsedBody } : {}),
    });
    if (this.channel.outboundWireByteLength(frame) > MAX_RELAY_WIRE_BYTES) {
      throw new Error("This message is too large to send to the paired Mac (limit 1 MB)");
    }

    const timeoutMs = init?.timeoutMs ?? this.rpcTimeoutMs;
    const response = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const currentChannel = this.channel!;
      let windowStart = Date.now();
      let windowsLeft = MAX_RPC_TIMEOUT_WINDOWS;
      const onTimeout = () => {
        const silent = this.lastReceivedAt < windowStart;
        windowsLeft -= 1;
        // On a slow link the answer waits behind other messages. Keep waiting while they arrive.
        if (!silent && windowsLeft > 0) {
          windowStart = Date.now();
          entry.timer = setTimeout(onTimeout, timeoutMs);
          return;
        }
        this.pendingRpcs.delete(id);
        // Nothing arrived at all: the socket is probably dead, so reconnect.
        if (this.channel === currentChannel && silent) {
          this.channel = null;
          this.authenticated = false;
          this.failPendingRpcs("Remote relay connection timed out");
          try {
            currentChannel.close(4004, "rpc_timeout");
          } catch {
            // ignore
          }
          this.setPhase("offline");
          this.emitStatus(false);
          this.scheduleReconnect();
        }
        reject(new Error(`Remote request timed out (${method} ${path})`));
      };
      const entry = { resolve, reject, timer: setTimeout(onTimeout, timeoutMs) };
      this.pendingRpcs.set(id, entry);

      void currentChannel
        .send(frame)
        .catch((err: unknown) => {
          clearTimeout(entry.timer);
          this.pendingRpcs.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });

    if (response.status < 200 || response.status >= 300) {
      const errBody = response.body as { message?: string; error?: string; commandVersion?: string } | undefined;
      throw Object.assign(
        new Error(errBody?.message ?? errBody?.error ?? `Request failed (${response.status})`),
        {
          status: response.status,
          code: errBody?.error,
          commandVersion: errBody?.error === "command_changed" ? errBody.commandVersion : undefined,
        },
      );
    }
    return response.body as T;
  }
}

export const sharedRemoteClient = new RemoteRelayClient();
// Start the relay handshake as soon as the app loads instead of waiting for React effects.
if (typeof window !== "undefined" && sharedRemoteClient.getStoredHost()) {
  void sharedRemoteClient.connectStoredHost();
}
