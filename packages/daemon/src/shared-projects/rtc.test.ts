import { afterEach, expect, it } from "vitest";
import { createPeerEngine } from "./rtc.js";
import { MAX_MESSAGE_BYTES, type PeerEvent } from "./transport.js";

const engines: ReturnType<typeof createPeerEngine>[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

function side() {
  const engine = createPeerEngine({ udp4: "127.0.0.1" });
  engines.push(engine);
  const events: PeerEvent[] = [];
  engine.onEvent((event) => events.push(event));
  return { engine, events };
}

function pair() {
  const a = side();
  const b = side();
  for (const [from, to] of [[a, b], [b, a]]) {
    from.engine.onEvent((event) => {
      if (event.ev === "description") to.engine.send({ ...event, op: event.ev });
      if (event.ev === "candidate") to.engine.send({ ...event, op: event.ev });
    });
  }
  b.engine.send({ op: "open", id: "test", offer: false, stun: [] });
  a.engine.send({ op: "open", id: "test", offer: true, stun: [] });
  return { a, b };
}

it("exchanges ordered binary messages on a direct loopback channel using the signaling wire format", async () => {
  const { a, b } = pair();
  const fingerprints = new Set<string>();
  for (const { events } of [a, b]) {
    await expect.poll(() => events.find((event) => event.ev === "open")).toMatchObject({ local: "host", remote: "host" });
    const description = events[0];
    if (description?.ev !== "description") throw new Error("Expected SDP before ICE candidates");
    expect(description.sdp).toMatch(/^o=- \d+ \d+ IN IP4 127\.0\.0\.1$/m);
    expect(description.sdp).toMatch(/^a=ice-pwd:[A-Za-z0-9+/]{24}$/m);
    expect(description.sdp).toMatch(/^a=msid-semantic: WMS$/m);
    const fingerprint = /^a=fingerprint:sha-256 (.+)$/m.exec(description.sdp);
    expect(fingerprint).not.toBeNull();
    fingerprints.add(fingerprint![1]!);
    expect(events.find((event) => event.ev === "candidate")).toMatchObject({
      candidate: expect.stringMatching(/^candidate:\d{1,10} 1 udp \d+ 127\.0\.0\.1 \d+ typ host/),
      sdpMid: "0", sdpMLineIndex: 0,
    });
  }
  expect(fingerprints.size).toBe(2);

  const large = Buffer.alloc(65_539, 7);
  large[large.length - 1] = 17;
  a.engine.send({ op: "send", id: "test", data: large });
  a.engine.send({ op: "send", id: "test", data: new Uint8Array() });
  b.engine.send({ op: "send", id: "test", data: Buffer.from("back") });
  const frames = (events: PeerEvent[]) => events.flatMap((e) => e.ev === "frame" ? [Buffer.from(e.data)] : []);
  await expect.poll(() => frames(b.events).length).toBe(2);
  expect(frames(b.events)[0]!.equals(large)).toBe(true);
  expect(frames(b.events)[1]).toHaveLength(0);
  await expect.poll(() => frames(a.events)).toEqual([Buffer.from("back")]);

  a.engine.send({ op: "send", id: "test", data: new Uint8Array(MAX_MESSAGE_BYTES + 1) });
  await expect.poll(() => a.events.at(-1)?.ev).toBe("closed");
  await expect.poll(() => b.events.at(-1)?.ev).toBe("closed");
});

it("refuses TURN and reports closure only once, even during setup", async () => {
  const { engine, events } = side();
  engine.send({ op: "open", id: "relay", offer: true, stun: ["turn:127.0.0.1"] });
  await expect.poll(() => events).toEqual([{ ev: "closed", id: "relay" }]);
  engine.send({ op: "open", id: "pending", offer: true, stun: [] });
  engine.close();
  engine.close();
  await new Promise((resolve) => setImmediate(resolve));
  expect(events).toEqual([{ ev: "closed", id: "relay" }, { ev: "closed", id: "pending" }]);
});
