import { WebSocket } from "ws";
import {
  MAX_RELAY_WIRE_BYTES,
  normalizeRelayWebSocketBaseUrl,
  type RelayConnectionStatus,
  type RelayStatusSnapshot,
} from "@gomsoon/protocol";
import {
  formatRelayPreimageAuthHeader,
  openDaemonSecureChannel,
  type KeyPair,
  type SecureChannel,
  type Transport,
  type TransportMessage,
} from "@gomsoon/relay";

export interface DaemonRelayTransportOptions {
  relayUrl: string;
  routeId: string;
  routeSecret: string;
  daemonKeyPair: KeyPair;
  daemonPublicKeyB64: string;
  keyFingerprint: string;
  onClientChannel: (channel: SecureChannel, connectionId: string) => void;
  onStatusChange?: (snapshot: RelayStatusSnapshot) => void;
  pingIntervalMs?: number;
  staleTimeoutMs?: number;
  readyTimeoutMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

export interface DaemonRelayTransportController {
  getStatus(): RelayStatusSnapshot;
  reconnectNow(): void;
  stop(): Promise<void>;
}

const DEFAULT_PING_INTERVAL_MS = 10_000;
const DEFAULT_STALE_TIMEOUT_MS = 30_000;
const DEFAULT_READY_TIMEOUT_MS = 8_000;
const DEFAULT_INITIAL_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;

const MAX_BUFFERED_BYTES = 4 * MAX_RELAY_WIRE_BYTES;

function wsToTransport(ws: WebSocket): Transport {
  const transport: Transport = {
    send(data) {
      if (ws.readyState !== WebSocket.OPEN) {
        throw new Error("Relay data socket is not open");
      }
      // A relay that stops reading must not fill the daemon's memory.
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        ws.terminate();
        throw new Error("Relay data socket is not reading");
      }
      if (typeof data === "string") {
        ws.send(data);
      } else if (data instanceof ArrayBuffer) {
        ws.send(Buffer.from(data));
      } else {
        ws.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      }
    },
    close(code, reason) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason);
      }
    },
    onmessage: null,
    onclose: null,
    onerror: null,
  };

  ws.on("message", (raw, isBinary) => {
    if (!isBinary) {
      transport.onmessage?.(Buffer.from(raw as Buffer).toString("utf8"));
      return;
    }
    const buf = Buffer.from(raw as Buffer);
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    transport.onmessage?.(copy.buffer as TransportMessage);
  });
  ws.on("close", (code, reason) => {
    transport.onclose?.(code, reason.toString("utf8"));
  });
  ws.on("error", (err) => {
    transport.onerror?.(err);
  });
  return transport;
}

function unrefTimer(timer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>): void {
  const maybe = timer as { unref?: () => void };
  maybe.unref?.();
}

export function startDaemonRelayTransport(
  options: DaemonRelayTransportOptions,
): DaemonRelayTransportController {
  const normalizedBaseUrl = normalizeRelayWebSocketBaseUrl(options.relayUrl);
  const authHeader = formatRelayPreimageAuthHeader(options.routeSecret);
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const staleTimeoutMs = options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const initialReconnectDelayMs = options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_MS;
  const maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;

  let stopped = false;
  let status: RelayConnectionStatus = "connecting";
  let reconnectAttempt = 0;
  let lastConnectedAt: string | null = null;
  let lastError: string | null = null;

  let controlWs: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let controlLastSeenAt = 0;

  const dataSockets = new Map<string, WebSocket>();
  const activeChannels = new Map<string, SecureChannel>();

  const buildSnapshot = (): RelayStatusSnapshot => ({
    status,
    relayUrl: normalizedBaseUrl,
    routeId: options.routeId,
    daemonPublicKey: options.daemonPublicKeyB64,
    keyFingerprint: options.keyFingerprint,
    connectedClients: activeChannels.size,
    reconnectAttempt,
    lastConnectedAt,
    lastError,
  });

  const emitStatus = () => {
    options.onStatusChange?.(buildSnapshot());
  };

  const setStatus = (next: RelayConnectionStatus, errorMessage?: string | null) => {
    status = next;
    if (errorMessage !== undefined) {
      lastError = errorMessage;
    }
    emitStatus();
  };

  const clearControlTimers = () => {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
  };

  const buildUrl = (extraParams: Record<string, string>): string => {
    const url = new URL(normalizedBaseUrl);
    url.searchParams.set("route", options.routeId);
    url.searchParams.set("role", "daemon");
    for (const [k, v] of Object.entries(extraParams)) {
      url.searchParams.set(k, v);
    }
    return url.toString();
  };

  const maxDataSockets = 16;
  const VALID_CONNECTION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

  const ensureClientDataSocket = (connectionId: string) => {
    if (
      stopped ||
      !VALID_CONNECTION_ID_RE.test(connectionId) ||
      dataSockets.has(connectionId) ||
      dataSockets.size >= maxDataSockets
    ) {
      return;
    }

    const ws = new WebSocket(buildUrl({ connectionId }), {
      headers: { Authorization: authHeader },
      handshakeTimeout: 10_000,
      maxPayload: MAX_RELAY_WIRE_BYTES,
      perMessageDeflate: false,
    });
    dataSockets.set(connectionId, ws);

    const openTimer = setTimeout(() => {
      if (stopped || ws.readyState === WebSocket.OPEN) return;
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }, 15_000);
    unrefTimer(openTimer);

    let dataLastSeenAt = Date.now();
    let dataKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
    const clearDataKeepalive = () => {
      if (dataKeepaliveTimer !== null) {
        clearInterval(dataKeepaliveTimer);
        dataKeepaliveTimer = null;
      }
    };

    ws.on("pong", () => {
      dataLastSeenAt = Date.now();
    });
    ws.on("message", () => {
      dataLastSeenAt = Date.now();
    });

    ws.on("open", () => {
      clearTimeout(openTimer);
      dataLastSeenAt = Date.now();
      dataKeepaliveTimer = setInterval(() => {
        if (stopped || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - dataLastSeenAt > staleTimeoutMs) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          return;
        }
        try {
          ws.ping();
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }, pingIntervalMs);
      unrefTimer(dataKeepaliveTimer);

      const transport = wsToTransport(ws);
      void openDaemonSecureChannel(transport, {
        daemonKeyPair: options.daemonKeyPair,
      })
        .then((channel) => {
          if (stopped) {
            channel.close(1001, "daemon_stopping");
            return;
          }
          activeChannels.set(connectionId, channel);
          emitStatus();
          channel.onClose(() => {
            if (activeChannels.get(connectionId) === channel) {
              activeChannels.delete(connectionId);
              emitStatus();
            }
          });
          options.onClientChannel(channel, connectionId);
        })
        .catch(() => {
          // Handshake rejected or timed out; transport already closed
        });
    });

    ws.on("close", () => {
      clearTimeout(openTimer);
      clearDataKeepalive();
      if (dataSockets.get(connectionId) === ws) {
        dataSockets.delete(connectionId);
      }
    });

    ws.on("error", () => {
      // close listener handles cleanup
    });
  };

  const scheduleReconnect = (reason?: string) => {
    if (stopped || reconnectTimer !== null) return;
    reconnectAttempt += 1;
    const delayMs = Math.min(
      maxReconnectDelayMs,
      initialReconnectDelayMs * Math.pow(2, Math.min(reconnectAttempt - 1, 5)),
    );
    setStatus(reconnectAttempt >= 3 && reason ? "error" : "reconnecting", reason ?? lastError);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectControl();
    }, delayMs);
    unrefTimer(reconnectTimer);
  };

  const connectControl = () => {
    if (stopped) return;
    clearControlTimers();

    if (controlWs) {
      const prev = controlWs;
      controlWs = null;
      try {
        prev.terminate();
      } catch {
        // ignore
      }
    }

    setStatus(reconnectAttempt > 0 ? "reconnecting" : "connecting", null);
    let attemptError: string | null = null;

    const ws = new WebSocket(buildUrl({ channel: "control" }), {
      headers: { Authorization: authHeader },
      handshakeTimeout: 10_000,
      maxPayload: 64 * 1024,
      perMessageDeflate: false,
    });
    controlWs = ws;
    let ready = false;

    const markReady = () => {
      if (controlWs !== ws || ready) return;
      ready = true;
      reconnectAttempt = 0;
      lastConnectedAt = new Date().toISOString();
      if (readyTimer !== null) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      setStatus("connected", null);
    };

    ws.on("open", () => {
      if (controlWs !== ws) return;
      controlLastSeenAt = Date.now();

      readyTimer = setTimeout(() => {
        if (stopped || controlWs !== ws || ready) return;
        lastError = "Relay control channel ready timeout";
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }, readyTimeoutMs);
      unrefTimer(readyTimer);

      keepaliveTimer = setInterval(() => {
        if (stopped || controlWs !== ws || ws.readyState !== WebSocket.OPEN) return;
        const staleForMs = Date.now() - controlLastSeenAt;
        if (staleForMs > staleTimeoutMs) {
          lastError = "Relay control socket became stale";
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          return;
        }
        try {
          ws.ping();
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }, pingIntervalMs);
      unrefTimer(keepaliveTimer);

      try {
        ws.ping();
      } catch {
        // ignore
      }
    });

    ws.on("pong", () => {
      if (controlWs !== ws) return;
      controlLastSeenAt = Date.now();
    });

    ws.on("message", (raw) => {
      if (controlWs !== ws) return;
      controlLastSeenAt = Date.now();
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(raw as Buffer).toString("utf8")) as unknown;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      const msg = parsed as Record<string, unknown>;

      if (msg["type"] === "sync" && Array.isArray(msg["connectionIds"])) {
        markReady();
        for (const cid of msg["connectionIds"].slice(0, maxDataSockets)) {
          if (typeof cid === "string") {
            const trimmed = cid.trim();
            if (VALID_CONNECTION_ID_RE.test(trimmed)) {
              ensureClientDataSocket(trimmed);
            }
          }
        }
        return;
      }

      if (msg["type"] === "connected" && typeof msg["connectionId"] === "string") {
        markReady();
        const trimmed = msg["connectionId"].trim();
        if (VALID_CONNECTION_ID_RE.test(trimmed)) {
          ensureClientDataSocket(trimmed);
        }
        return;
      }

      if (msg["type"] === "disconnected" && typeof msg["connectionId"] === "string") {
        const cid = msg["connectionId"].trim();
        if (!VALID_CONNECTION_ID_RE.test(cid)) return;
        const existing = dataSockets.get(cid);
        if (existing) {
          // Terminate immediately so ws.on("close") cleans up dataSockets without leaking or bypassing maxDataSockets
          try {
            existing.terminate();
          } catch {
            // ignore
          }
        }
        return;
      }

      if (msg["type"] === "ping") {
        markReady();
        try {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        } catch {
          // ignore
        }
        return;
      }

      if (msg["type"] === "pong") {
        markReady();
      }
    });

    ws.on("error", (err) => {
      if (controlWs !== ws) return;
      attemptError = err.message || "Relay connection error";
      lastError = attemptError;
    });

    ws.on("close", (code, reasonBuf) => {
      if (controlWs !== ws) return;
      controlWs = null;
      clearControlTimers();
      const closeReason = reasonBuf.toString("utf8").trim();
      const reason = closeReason || attemptError || (code ? `WebSocket closed (${code})` : undefined);
      scheduleReconnect(reason);
    });
  };

  const reconnectNow = () => {
    if (stopped) return;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    // Tear down potentially half-open data sockets so fresh sockets attach cleanly on wake
    for (const ch of activeChannels.values()) {
      try {
        ch.close(1001, "relay_reconnecting");
      } catch {
        // ignore
      }
    }
    activeChannels.clear();
    for (const ws of dataSockets.values()) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    dataSockets.clear();
    reconnectAttempt = 0;
    connectControl();
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    clearControlTimers();
    if (controlWs) {
      const ws = controlWs;
      controlWs = null;
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    for (const ch of activeChannels.values()) {
      try {
        ch.close(1001, "daemon_stopping");
      } catch {
        // ignore
      }
    }
    activeChannels.clear();
    for (const ws of dataSockets.values()) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    dataSockets.clear();
    status = "disabled";
    emitStatus();
  };

  connectControl();

  return {
    getStatus: buildSnapshot,
    reconnectNow,
    stop,
  };
}
