/**
 * End-to-end encrypted relay channel using Noise_NK_25519_ChaChaPoly_SHA256
 * with authenticated chunked record framing. No plaintext or legacy fallback.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { decodeBase64Strict, encodeBase64 } from "./base64.js";
import {
  CipherState,
  DH_BYTES,
  NoiseProtocolError,
  createNoiseInitiator,
  createNoiseResponder,
  generateNoiseKeyPair,
  type NoiseHandshake,
  type NoiseKeyPair,
} from "./noise/index.js";
import {
  decodeProtectedRecord,
  encodeProtectedRecord,
  protectedRecordByteLength,
} from "./protected-records.js";

export type KeyPair = NoiseKeyPair;
export type TransportMessage = string | ArrayBuffer;

export interface Transport {
  send(data: string | Uint8Array | ArrayBuffer): void | Promise<void>;
  close(code?: number, reason?: string): void;
  onmessage: ((data: TransportMessage) => void) | null;
  onclose: ((code: number, reason: string) => void) | null;
  onerror: ((error: Error) => void) | null;
}

export interface SecureChannelEvents {
  onopen?: () => void;
  onmessage?: (data: string | ArrayBuffer) => void;
  onclose?: (code: number, reason: string) => void;
  onerror?: (error: Error) => void;
}

export interface SecureChannel {
  send(data: string | ArrayBuffer): Promise<void>;
  close(code?: number, reason?: string): void;
  isOpen(): boolean;
  outboundWireByteLength(data: string | ArrayBuffer): number;
  onTransitionToOpen(cb: () => void): void;
  onMessage(cb: (data: string | ArrayBuffer) => void): void;
  onClose(cb: () => void): void;
}

export interface ClientSecureChannelOptions {
  daemonPublicKeyB64: string;
  events?: SecureChannelEvents;
  handshakeRetryMs?: number;
}

export interface DaemonSecureChannelOptions {
  daemonKeyPair: KeyPair;
  events?: SecureChannelEvents;
  handshakeTimeoutMs?: number;
}

export class SecureChannelRejectedError extends Error {
  constructor(
    message: string,
    readonly closeCode: number,
    readonly closeReason: string,
  ) {
    super(message);
    this.name = "SecureChannelRejectedError";
  }
}

export const PROTECTED_MODE_REQUIRED_CLOSE_CODE = 1008;
export const PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE = 4002;
export const PROTECTED_RECORD_FAILED_CLOSE_CODE = 4003;
const DAEMON_RECORD_FAILURE_CLOSE_CODE = 1011;

const NOISE_PROLOGUE = new TextEncoder().encode("gomsoon-relay-e2ee/1");
const PROTECTED_ENVELOPE_VERSION = 1;
const HANDSHAKE_PARAMS = new Uint8Array([0x01, 0x01]); // v1, binaryCiphertext=true
const DEFAULT_HANDSHAKE_RETRY_MS = 1000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_PENDING_SENDS = 64;
const MAX_PENDING_BYTES = 1024 * 1024;

interface HelloEnvelope {
  type: "e2ee_hello";
  v: 1;
  message: string;
}

interface ReadyEnvelope {
  type: "e2ee_ready";
  v: 1;
  message: string;
}

export function generateKeyPair(): KeyPair {
  return generateNoiseKeyPair();
}

export function exportPublicKey(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== DH_BYTES) {
    throw new Error(`Invalid public key length (expected ${DH_BYTES})`);
  }
  return encodeBase64(publicKey);
}

export function importPublicKey(base64: string): Uint8Array {
  const bytes = decodeBase64Strict(base64);
  if (bytes.byteLength !== DH_BYTES) {
    throw new Error(`Invalid public key length (expected ${DH_BYTES})`);
  }
  return bytes;
}

export function exportSecretKey(secretKey: Uint8Array): string {
  if (!(secretKey instanceof Uint8Array) || secretKey.byteLength !== DH_BYTES) {
    throw new Error(`Invalid secret key length (expected ${DH_BYTES})`);
  }
  return encodeBase64(secretKey);
}

export function importSecretKey(base64: string): Uint8Array {
  const bytes = decodeBase64Strict(base64);
  if (bytes.byteLength !== DH_BYTES) {
    throw new Error(`Invalid secret key length (expected ${DH_BYTES})`);
  }
  return bytes;
}

export function derivePublicKeyFromSecret(secretKey: Uint8Array): Uint8Array {
  if (secretKey.byteLength !== DH_BYTES) {
    throw new Error(`Invalid secret key length (expected ${DH_BYTES})`);
  }
  return x25519.getPublicKey(secretKey);
}

function toBytes(data: string | ArrayBuffer): { kind: "text" | "binary"; bytes: Uint8Array } {
  if (typeof data === "string") {
    return { kind: "text", bytes: new TextEncoder().encode(data) };
  }
  return { kind: "binary", bytes: new Uint8Array(data) };
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function unrefTimer(timer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>): void {
  const maybeTimer = timer as { unref?: () => void };
  maybeTimer.unref?.();
}

function parseEnvelope(raw: TransportMessage): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

class ActiveProtectedChannel implements SecureChannel {
  private open = true;
  private closed = false;
  private readonly closeCallbacks: Array<() => void> = [];
  private readonly messageCallbacks: Array<(data: string | ArrayBuffer) => void> = [];
  private readonly bufferedIncoming: Array<string | ArrayBuffer> = [];

  constructor(
    private readonly transport: Transport,
    private readonly sendCipher: CipherState,
    private readonly receiveCipher: CipherState,
    private readonly events: SecureChannelEvents,
    private readonly recordFailureCloseCode: number,
    private readonly acceptedHelloText: string | null = null,
  ) {
    if (events.onmessage) {
      this.messageCallbacks.push(events.onmessage);
    }
    this.transport.onmessage = (message) => this.handleIncoming(message);
    this.transport.onclose = (code, reason) => this.notifyClose(code, reason);
    this.transport.onerror = (err) => this.events.onerror?.(err);
  }

  isOpen(): boolean {
    return this.open && !this.closed;
  }

  outboundWireByteLength(data: string | ArrayBuffer): number {
    const { bytes } = toBytes(data);
    return protectedRecordByteLength(bytes.byteLength);
  }

  async send(data: string | ArrayBuffer): Promise<void> {
    if (!this.isOpen()) {
      throw new Error("Secure channel is closed");
    }
    const { kind, bytes } = toBytes(data);
    const wire = encodeProtectedRecord(kind, bytes, this.sendCipher);
    await this.transport.send(wire);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.notifyClose(code, reason);
    try {
      this.transport.close(code, reason);
    } catch {
      // ignore close errors on already-closing transport
    }
  }

  onTransitionToOpen(cb: () => void): void {
    if (this.isOpen()) cb();
  }

  onMessage(cb: (data: string | ArrayBuffer) => void): void {
    this.messageCallbacks.push(cb);
    if (this.bufferedIncoming.length > 0) {
      for (const item of this.bufferedIncoming.splice(0)) {
        try {
          cb(item);
        } catch {
          // ignore listener failure
        }
      }
    }
  }

  onClose(cb: () => void): void {
    if (this.closed) {
      cb();
      return;
    }
    this.closeCallbacks.push(cb);
  }

  private dispatchIncoming(payload: string | ArrayBuffer): void {
    if (this.messageCallbacks.length === 0) {
      if (this.bufferedIncoming.length >= MAX_PENDING_SENDS) {
        this.failRecord("Inbound buffer overflow before listener attached");
        return;
      }
      this.bufferedIncoming.push(payload);
      return;
    }
    for (const cb of this.messageCallbacks) {
      try {
        cb(payload);
      } catch {
        // ignore listener failure
      }
    }
  }

  private handleIncoming(message: TransportMessage): void {
    if (this.closed) return;
    if (typeof message === "string") {
      // Ignore exact retransmission of the initial e2ee_hello sent while e2ee_ready was in flight
      if (this.acceptedHelloText !== null && message === this.acceptedHelloText) {
        return;
      }
      this.failRecord("Expected binary protected record");
      return;
    }
    if (!(message instanceof ArrayBuffer)) {
      this.failRecord("Expected binary protected record");
      return;
    }
    try {
      const decoded = decodeProtectedRecord(new Uint8Array(message), this.receiveCipher);
      if (decoded.kind === "text") {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(decoded.data);
        this.dispatchIncoming(text);
      } else {
        this.dispatchIncoming(toExactArrayBuffer(decoded.data));
      }
    } catch (err) {
      this.failRecord(err instanceof Error ? err.message : "Protected record decode failed");
    }
  }

  private failRecord(reason: string): void {
    this.events.onerror?.(new NoiseProtocolError(reason));
    this.close(this.recordFailureCloseCode, reason.slice(0, 120));
  }

  private notifyClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.sendCipher.clear();
    this.receiveCipher.clear();
    for (const cb of this.closeCallbacks.splice(0)) {
      try {
        cb();
      } catch {
        // ignore listener failure
      }
    }
    this.events.onclose?.(code, reason);
  }
}

export async function openClientSecureChannel(
  transport: Transport,
  options: ClientSecureChannelOptions,
): Promise<SecureChannel> {
  const events = options.events ?? {};
  const daemonPublicKey = importPublicKey(options.daemonPublicKeyB64);
  const noise: NoiseHandshake = createNoiseInitiator({
    remoteStatic: daemonPublicKey,
    prologue: NOISE_PROLOGUE,
  });
  const msg1 = noise.writeMessage(HANDSHAKE_PARAMS);
  const hello: HelloEnvelope = {
    type: "e2ee_hello",
    v: PROTECTED_ENVELOPE_VERSION,
    message: encodeBase64(msg1),
  };
  const helloText = JSON.stringify(hello);

  let state: "handshaking" | "open" | "closed" = "handshaking";
  let active: ActiveProtectedChannel | null = null;
  let pendingBytes = 0;
  const pendingSends: Array<{
    data: string | ArrayBuffer;
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];
  const openCallbacks: Array<() => void> = [];
  const messageCallbacks: Array<(data: string | ArrayBuffer) => void> = [];
  const closeCallbacks: Array<() => void> = [];

  let retryTimer: ReturnType<typeof setInterval> | null = null;
  const clearRetry = () => {
    if (retryTimer !== null) {
      clearInterval(retryTimer);
      retryTimer = null;
    }
  };

  const failPending = (err: Error) => {
    for (const item of pendingSends.splice(0)) {
      item.reject(err);
    }
    pendingBytes = 0;
  };

  const finishClose = (code: number, reason: string) => {
    if (state === "closed") return;
    state = "closed";
    clearRetry();
    failPending(new Error(`Secure channel closed (${code}: ${reason})`));
    for (const cb of closeCallbacks.splice(0)) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    events.onclose?.(code, reason);
  };

  const abortHandshake = (reason: string) => {
    const err = new NoiseProtocolError(reason);
    events.onerror?.(err);
    finishClose(PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE, reason.slice(0, 120));
    try {
      transport.close(PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE, reason.slice(0, 120));
    } catch {
      // ignore
    }
  };

  transport.onclose = (code, reason) => finishClose(code, reason);
  transport.onerror = (err) => events.onerror?.(err);
  transport.onmessage = (message) => {
    if (state !== "handshaking") return;
    const env = parseEnvelope(message);
    if (
      !env ||
      env["type"] !== "e2ee_ready" ||
      env["v"] !== PROTECTED_ENVELOPE_VERSION ||
      typeof env["message"] !== "string"
    ) {
      abortHandshake("Invalid e2ee_ready envelope");
      return;
    }

    let msg2: Uint8Array;
    try {
      msg2 = decodeBase64Strict(env["message"]);
    } catch {
      abortHandshake("Malformed e2ee_ready payload");
      return;
    }

    let peerParams: Uint8Array;
    try {
      peerParams = noise.readMessage(msg2);
    } catch (err) {
      abortHandshake(err instanceof Error ? err.message : "Noise handshake failed");
      return;
    }

    if (
      peerParams.byteLength !== HANDSHAKE_PARAMS.byteLength ||
      peerParams[0] !== HANDSHAKE_PARAMS[0] ||
      peerParams[1] !== HANDSHAKE_PARAMS[1]
    ) {
      abortHandshake("Unsupported E2EE parameters");
      return;
    }

    clearRetry();
    const { send, receive } = noise.split();
    state = "open";
    active = new ActiveProtectedChannel(
      transport,
      send,
      receive,
      {
        onmessage: (data) => {
          events.onmessage?.(data);
          for (const cb of messageCallbacks) {
            try {
              cb(data);
            } catch {
              // ignore
            }
          }
        },
        onerror: events.onerror,
        onclose: (code, reason) => finishClose(code, reason),
      },
      PROTECTED_RECORD_FAILED_CLOSE_CODE,
    );

    const queued = pendingSends.splice(0);
    pendingBytes = 0;
    for (const item of queued) {
      active.send(item.data).then(item.resolve, item.reject);
    }

    for (const cb of openCallbacks.splice(0)) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    events.onopen?.();
  };

  const sendHello = () => {
    if (state !== "handshaking") return;
    try {
      const res = transport.send(helloText);
      if (res) {
        void res.catch((err: unknown) => {
          events.onerror?.(err instanceof Error ? err : new Error(String(err)));
        });
      }
    } catch (err) {
      events.onerror?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  sendHello();
  retryTimer = setInterval(sendHello, options.handshakeRetryMs ?? DEFAULT_HANDSHAKE_RETRY_MS);
  unrefTimer(retryTimer);

  return {
    send(data) {
      if (state === "closed") {
        return Promise.reject(new Error("Secure channel is closed"));
      }
      if (active) {
        return active.send(data);
      }
      const { bytes } = toBytes(data);
      if (pendingSends.length >= MAX_PENDING_SENDS || pendingBytes + bytes.byteLength > MAX_PENDING_BYTES) {
        return Promise.reject(new Error("Pre-open send queue full"));
      }
      pendingBytes += bytes.byteLength;
      return new Promise<void>((resolve, reject) => {
        pendingSends.push({ data, resolve, reject });
      });
    },
    close(code = 1000, reason = "") {
      if (active) {
        active.close(code, reason);
        return;
      }
      finishClose(code, reason);
      try {
        transport.close(code, reason);
      } catch {
        // ignore
      }
    },
    isOpen() {
      return state === "open" && active !== null && active.isOpen();
    },
    outboundWireByteLength(data) {
      const { bytes } = toBytes(data);
      return protectedRecordByteLength(bytes.byteLength);
    },
    onTransitionToOpen(cb) {
      if (state === "open") {
        cb();
        return;
      }
      if (state === "handshaking") openCallbacks.push(cb);
    },
    onMessage(cb) {
      if (active) {
        active.onMessage(cb);
        return;
      }
      messageCallbacks.push(cb);
    },
    onClose(cb) {
      if (state === "closed") {
        cb();
        return;
      }
      closeCallbacks.push(cb);
    },
  };
}

export function openDaemonSecureChannel(
  transport: Transport,
  options: DaemonSecureChannelOptions,
): Promise<SecureChannel> {
  const events = options.events ?? {};
  const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

  return new Promise<SecureChannel>((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new SecureChannelRejectedError(
        "E2EE handshake timed out",
        PROTECTED_MODE_REQUIRED_CLOSE_CODE,
        "E2EE handshake timed out",
      );
      try {
        transport.close(err.closeCode, err.closeReason);
      } catch {
        // ignore
      }
      reject(err);
    }, timeoutMs);
    unrefTimer(timer);

    const fail = (message: string, closeCode = PROTECTED_MODE_REQUIRED_CLOSE_CODE) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const err = new SecureChannelRejectedError(message, closeCode, message.slice(0, 120));
      try {
        transport.close(err.closeCode, err.closeReason);
      } catch {
        // ignore
      }
      reject(err);
    };

    transport.onclose = (code, reason) => {
      fail(`Transport closed during handshake (${code}: ${reason})`, code || 1006);
    };
    transport.onerror = (err) => {
      events.onerror?.(err);
    };
    transport.onmessage = (message) => {
      if (settled) return;
      const env = parseEnvelope(message);
      if (
        !env ||
        env["type"] !== "e2ee_hello" ||
        env["v"] !== PROTECTED_ENVELOPE_VERSION ||
        typeof env["message"] !== "string"
      ) {
        fail("Expected protected Noise_NK e2ee_hello");
        return;
      }

      let msg1: Uint8Array;
      try {
        msg1 = decodeBase64Strict(env["message"]);
      } catch {
        fail("Malformed e2ee_hello base64");
        return;
      }

      const noise = createNoiseResponder({
        localStatic: options.daemonKeyPair,
        prologue: NOISE_PROLOGUE,
      });

      let peerParams: Uint8Array;
      try {
        peerParams = noise.readMessage(msg1);
      } catch (err) {
        fail(err instanceof Error ? err.message : "Noise handshake authentication failed");
        return;
      }

      if (
        peerParams.byteLength !== HANDSHAKE_PARAMS.byteLength ||
        peerParams[0] !== HANDSHAKE_PARAMS[0] ||
        peerParams[1] !== HANDSHAKE_PARAMS[1]
      ) {
        fail("Unsupported E2EE parameters");
        return;
      }

      let msg2: Uint8Array;
      try {
        msg2 = noise.writeMessage(HANDSHAKE_PARAMS);
      } catch (err) {
        fail(err instanceof Error ? err.message : "Noise response failed");
        return;
      }

      const ready: ReadyEnvelope = {
        type: "e2ee_ready",
        v: PROTECTED_ENVELOPE_VERSION,
        message: encodeBase64(msg2),
      };

      const { send, receive } = noise.split();
      settled = true;
      clearTimeout(timer);

      const channel = new ActiveProtectedChannel(
        transport,
        send,
        receive,
        events,
        DAEMON_RECORD_FAILURE_CLOSE_CODE,
        typeof message === "string" ? message : null,
      );

      try {
        const res = transport.send(JSON.stringify(ready));
        if (res) {
          void res.catch((err: unknown) => {
            events.onerror?.(err instanceof Error ? err : new Error(String(err)));
            channel.close(DAEMON_RECORD_FAILURE_CLOSE_CODE, "Failed to send e2ee_ready");
          });
        }
      } catch (err) {
        events.onerror?.(err instanceof Error ? err : new Error(String(err)));
        channel.close(DAEMON_RECORD_FAILURE_CLOSE_CODE, "Failed to send e2ee_ready");
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      events.onopen?.();
      resolve(channel);
    };
  });
}
