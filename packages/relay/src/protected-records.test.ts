import { describe, expect, it } from "vitest";
import {
  createNoiseInitiator,
  createNoiseResponder,
  generateNoiseKeyPair,
  NoiseProtocolError,
} from "./noise/index.js";
import {
  MAX_CHUNK_DATA_BYTES,
  decodeProtectedRecord,
  encodeProtectedRecord,
  protectedRecordByteLength,
} from "./protected-records.js";

function makePair() {
  const daemon = generateNoiseKeyPair();
  const prologue = new TextEncoder().encode("gomsoon-relay-e2ee/1");
  const init = createNoiseInitiator({ remoteStatic: daemon.publicKey, prologue });
  const resp = createNoiseResponder({ localStatic: daemon, prologue });
  resp.readMessage(init.writeMessage(new Uint8Array(0)));
  init.readMessage(resp.writeMessage(new Uint8Array(0)));
  return { client: init.split(), daemon: resp.split() };
}

describe("protected-records", () => {
  it("round-trips empty, small, and multi-chunk text and binary frames", () => {
    const { client, daemon } = makePair();
    const samples: Array<{ kind: "text" | "binary"; data: Uint8Array }> = [
      { kind: "text", data: new Uint8Array(0) },
      { kind: "text", data: new TextEncoder().encode('{"type":"hello"}') },
      { kind: "binary", data: new Uint8Array(MAX_CHUNK_DATA_BYTES * 2 + 123).map((_, i) => i & 0xff) },
    ];

    for (const sample of samples) {
      const wire = encodeProtectedRecord(sample.kind, sample.data, client.send);
      expect(wire.byteLength).toBe(protectedRecordByteLength(sample.data.byteLength));
      const decoded = decodeProtectedRecord(wire, daemon.receive);
      expect(decoded.kind).toBe(sample.kind);
      expect(decoded.data).toEqual(sample.data);
    }
  });

  it("rejects tampered, truncated, merged, and empty records", () => {
    const { client, daemon } = makePair();
    const payload = new TextEncoder().encode("secret command");
    const wire1 = encodeProtectedRecord("text", payload, client.send);
    const wire2 = encodeProtectedRecord("text", payload, client.send);

    const flipped = wire1.slice();
    flipped[flipped.byteLength - 1]! ^= 0x01;
    expect(() => decodeProtectedRecord(flipped, daemon.receive)).toThrow(NoiseProtocolError);
    expect(() => decodeProtectedRecord(wire1.subarray(0, wire1.byteLength - 1), daemon.receive)).toThrow(
      NoiseProtocolError,
    );
    expect(() => decodeProtectedRecord(new Uint8Array(0), daemon.receive)).toThrow(NoiseProtocolError);

    // Original untouched record still decrypts because failed authentication attempts did not advance nonce
    expect(decodeProtectedRecord(wire1, daemon.receive).data).toEqual(payload);

    // Merged two records into one wire message must fail framing length verification
    const wire3 = encodeProtectedRecord("text", payload, client.send);
    const merged = new Uint8Array(wire2.byteLength + wire3.byteLength);
    merged.set(wire2, 0);
    merged.set(wire3, wire2.byteLength);
    expect(() => decodeProtectedRecord(merged, daemon.receive)).toThrow("record length mismatch");
  });
});
