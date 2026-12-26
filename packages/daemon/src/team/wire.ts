/**
 * How the two ends of a team connection pace what they send. A channel says
 * nothing about when a message has arrived, so the far end acknowledges how many
 * bytes it has taken, and no more than one window is ever unacknowledged. What
 * does not fit waits here, and is asked about again right before it leaves.
 */
export const WINDOW_BYTES = 4 * 1024 * 1024;
/** A far end that stops taking is let go once this much waits for it. */
const MAX_WAITING_BYTES = 16 * 1024 * 1024;
/** Marks a frame of a file's bytes; every other frame is JSON. */
const CHUNK = 0;

export interface Frames {
  send(data: Uint8Array): void;
  close(): void;
  onFrame(fn: (data: Uint8Array) => void): void;
}

export interface PipeOptions {
  /** Asked right before anything is sent or taken. False ends the connection. */
  allowed?(): boolean;
  /** The next message is not delivered, nor this one acknowledged, until what this returns has settled. */
  message(value: unknown): void | Promise<void>;
  chunk?(transfer: string, bytes: Uint8Array): void | Promise<void>;
  closed?(): void;
}

export interface TeamPipe {
  /** Settles once the message has left. Rejects when the connection closed first. */
  send(message: object): Promise<void>;
  /** Settles once the far end has taken these bytes, so that nothing more is read for a member who left. */
  chunk(transfer: string, bytes: Uint8Array): Promise<void>;
  close(): void;
}

interface Waiting {
  frame: Uint8Array;
  left(sent: number): void;
  reject(error: Error): void;
}

const encode = (value: object) => new TextEncoder().encode(JSON.stringify(value));

function decode(data: Uint8Array): { chunk: [string, Uint8Array] } | { value: object } | undefined {
  try {
    if (data[0] === CHUNK) {
      const start = 2 + data[1]!;
      if (data.byteLength < 2 || data.byteLength < start) return;
      return { chunk: [new TextDecoder().decode(data.subarray(2, start)), data.subarray(start)] };
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? { value } : undefined;
  } catch {
    return;
  }
}

export function teamPipe(channel: Frames, options: PipeOptions): TeamPipe {
  let sent = 0;
  let acked = 0;
  let waitingBytes = 0;
  let received = 0;
  let taken = 0;
  let closed = false;
  let inbound = Promise.resolve();
  const waiting: Waiting[] = [];
  const unconfirmed: { at: number; resolve(): void; reject(error: Error): void }[] = [];
  const gone = () => new Error("The team connection closed");

  function close() {
    if (closed) return;
    closed = true;
    channel.close();
    for (const item of [...waiting.splice(0), ...unconfirmed.splice(0)]) item.reject(gone());
    waitingBytes = 0;
    options.closed?.();
  }

  function permitted() {
    if (!closed && (options.allowed?.() ?? true)) return true;
    close();
    return false;
  }

  function put(frame: Uint8Array) {
    try {
      channel.send(frame);
    } catch {
      close();
    }
  }

  function pump() {
    while (waiting.length) {
      const next = waiting[0]!;
      if (sent > acked && sent - acked + next.frame.byteLength > WINDOW_BYTES) return;
      if (!permitted()) return;
      waiting.shift();
      waitingBytes -= next.frame.byteLength;
      sent += next.frame.byteLength;
      put(next.frame);
      next.left(sent);
    }
  }

  function enqueue(frame: Uint8Array, confirmed: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      if (closed) return reject(gone());
      if (frame.byteLength > WINDOW_BYTES) return reject(new RangeError("The message is too large"));
      waitingBytes += frame.byteLength;
      waiting.push({
        frame,
        reject,
        left: (at) => confirmed ? void unconfirmed.push({ at, resolve, reject }) : resolve(),
      });
      if (waitingBytes > MAX_WAITING_BYTES) return close();
      pump();
    });
  }

  function acknowledged(count: unknown) {
    if (!Number.isSafeInteger(count) || (count as number) > sent) return close();
    acked = Math.max(acked, count as number);
    while (unconfirmed.length && unconfirmed[0]!.at <= acked) unconfirmed.shift()!.resolve();
    pump();
  }

  channel.onFrame((data) => {
    if (closed) return;
    const frame = decode(data);
    if (!frame) return close();
    if ("value" in frame && "ack" in frame.value) return acknowledged(frame.value.ack);
    received += data.byteLength;
    // More than a window and what is on its way means the far end does not wait.
    if (received - taken > 2 * WINDOW_BYTES) return close();
    inbound = inbound.then(async () => {
      if (!permitted()) return;
      if ("chunk" in frame) await options.chunk?.(...frame.chunk);
      else await options.message(frame.value);
      taken += data.byteLength;
      if (permitted()) put(encode({ ack: taken }));
    }).catch(close);
  });

  return {
    send: (message) => enqueue(encode(message), false),
    chunk: (transfer, bytes) => {
      const id = new TextEncoder().encode(transfer);
      const frame = new Uint8Array(2 + id.byteLength + bytes.byteLength);
      frame.set([CHUNK, id.byteLength]);
      frame.set(id, 2);
      frame.set(bytes, 2 + id.byteLength);
      return enqueue(frame, true);
    },
    close,
  };
}
