import { describe, expect, it } from "vitest";
import { teamPipe, WINDOW_BYTES, type Frames } from "./wire.js";

/** A channel whose far end is driven by hand: nothing is acknowledged unless a test says so. */
function channel() {
  const sent: Uint8Array[] = [];
  let listener: (data: Uint8Array) => void = () => {};
  let closed = false;
  const frames: Frames = {
    send: (data) => void sent.push(data),
    close: () => { closed = true; },
    onFrame: (fn) => { listener = fn; },
  };
  return {
    frames,
    sent,
    closed: () => closed,
    arrive: (value: unknown) => listener(new TextEncoder().encode(JSON.stringify(value))),
  };
}

/** Two ends that hand each other what is sent, one turn later. */
function pair() {
  const listeners: Record<"a" | "b", (data: Uint8Array) => void> = { a: () => {}, b: () => {} };
  const sent: Record<"a" | "b", Uint8Array[]> = { a: [], b: [] };
  const end = (own: "a" | "b", other: "a" | "b"): Frames => ({
    send: (data) => {
      sent[own].push(data);
      queueMicrotask(() => listeners[other](data));
    },
    close: () => {},
    onFrame: (fn) => { listeners[own] = fn; },
  });
  return { a: end("a", "b"), b: end("b", "a"), sent };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const big = (mark: number) => ({ mark, text: "x".repeat(1_500_000) });
const bytesOf = (frames: Uint8Array[]) => frames.reduce((sum, frame) => sum + frame.byteLength, 0);

describe("paced team pipe", () => {
  it("keeps at most four MiB unacknowledged and goes on as acknowledgements arrive", async () => {
    const far = channel();
    const pipe = teamPipe(far.frames, { message: () => {} });
    const sends = [1, 2, 3, 4].map((mark) => pipe.send(big(mark)));
    await settle();
    expect(far.sent).toHaveLength(2);
    expect(bytesOf(far.sent)).toBeLessThanOrEqual(WINDOW_BYTES);

    far.arrive({ ack: far.sent[0]!.byteLength });
    await settle();
    expect(far.sent).toHaveLength(3);
    far.arrive({ ack: bytesOf(far.sent) });
    await Promise.all(sends);
    expect(far.sent).toHaveLength(4);
  });

  it("asks right before every send, so that nothing already waiting leaves after access is gone", async () => {
    const far = channel();
    let allowed = true;
    const pipe = teamPipe(far.frames, { allowed: () => allowed, message: () => {} });
    const sends = [1, 2, 3].map((mark) => pipe.send(big(mark)));
    await settle();
    expect(far.sent).toHaveLength(2);

    allowed = false;
    far.arrive({ ack: bytesOf(far.sent) });
    await expect(sends[2]).rejects.toThrow();
    expect(far.sent).toHaveLength(2);
    expect(far.closed()).toBe(true);
    await expect(pipe.send({ after: true })).rejects.toThrow();
  });

  it("holds a chunk's sender until that chunk is acknowledged", async () => {
    const far = channel();
    const pipe = teamPipe(far.frames, { message: () => {} });
    let done = false;
    const first = pipe.chunk("transfer-1", new Uint8Array([1, 2, 3])).then(() => { done = true; });
    await settle();
    expect(far.sent).toHaveLength(1);
    expect(done).toBe(false);
    far.arrive({ ack: far.sent[0]!.byteLength });
    await first;
    expect(done).toBe(true);
  });

  it("closes on an acknowledgement of more than was sent", async () => {
    const far = channel();
    const pipe = teamPipe(far.frames, { message: () => {} });
    await pipe.send({ one: 1 });
    far.arrive({ ack: far.sent[0]!.byteLength + 1 });
    await settle();
    expect(far.closed()).toBe(true);
  });

  it("delivers messages and chunks in order, and acknowledges a chunk only once it was taken", async () => {
    const { a, b, sent } = pair();
    const got: unknown[] = [];
    let release = () => {};
    teamPipe(b, {
      message: (value) => void got.push(value),
      chunk: (transfer, bytes) => {
        got.push([transfer, [...bytes]]);
        return new Promise<void>((resolve) => { release = resolve; });
      },
    });
    const sender = teamPipe(a, { message: () => {} });
    await sender.send({ hello: "there" });
    let taken = false;
    const chunk = sender.chunk("t-1", new Uint8Array([7, 8])).then(() => { taken = true; });
    await sender.send({ after: true });
    await settle();
    expect(got).toEqual([{ hello: "there" }, ["t-1", [7, 8]]]);
    expect(taken).toBe(false);
    release();
    await chunk;
    await settle();
    expect(got).toEqual([{ hello: "there" }, ["t-1", [7, 8]], { after: true }]);
    expect(sent.b.length).toBeGreaterThanOrEqual(3);
  });

  it("closes when more waits to be sent than it will hold", async () => {
    const far = channel();
    const pipe = teamPipe(far.frames, { message: () => {} });
    const sends = Array.from({ length: 20 }, (_, mark) => pipe.send(big(mark)).catch(() => {}));
    await Promise.all(sends);
    expect(far.closed()).toBe(true);
  });
});
