import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519.js";
import {
  CipherState,
  NOISE_NK_PROTOCOL_NAME,
  NoiseProtocolError,
  createNoiseInitiator,
  createNoiseResponder,
  generateNoiseKeyPair,
} from "./index.js";
import vectors from "./fixtures/nk-25519-chachapoly-sha256.json" with { type: "json" };

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
function fromHex(hexText: string): Uint8Array {
  return new Uint8Array(Buffer.from(hexText, "hex"));
}
function keyPairFromSecret(secretHex: string) {
  const secretKey = fromHex(secretHex);
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

describe(NOISE_NK_PROTOCOL_NAME, () => {
  for (const vector of vectors.vectors) {
    it(`matches official Noise NK vector (${vector.source})`, () => {
      expect(vector.name).toBe(NOISE_NK_PROTOCOL_NAME);
      const responderStatic = keyPairFromSecret(vector.resp_static);
      expect(hex(responderStatic.publicKey)).toBe(vector.init_remote_static);

      const initiator = createNoiseInitiator({
        remoteStatic: fromHex(vector.init_remote_static),
        prologue: fromHex(vector.init_prologue),
        ephemeral: keyPairFromSecret(vector.init_ephemeral),
      });
      const responder = createNoiseResponder({
        localStatic: responderStatic,
        prologue: fromHex(vector.resp_prologue),
        ephemeral: keyPairFromSecret(vector.resp_ephemeral),
      });

      const [m1, m2, ...transport] = vector.messages;
      const msg1 = initiator.writeMessage(fromHex(m1!.payload));
      expect(hex(msg1)).toBe(m1!.ciphertext);
      expect(hex(responder.readMessage(msg1))).toBe(m1!.payload);

      const msg2 = responder.writeMessage(fromHex(m2!.payload));
      expect(hex(msg2)).toBe(m2!.ciphertext);
      expect(hex(initiator.readMessage(msg2))).toBe(m2!.payload);

      expect(initiator.isComplete()).toBe(true);
      expect(responder.isComplete()).toBe(true);
      if ("handshake_hash" in vector && typeof vector.handshake_hash === "string") {
        expect(hex(initiator.handshakeHash())).toBe(vector.handshake_hash);
        expect(hex(responder.handshakeHash())).toBe(vector.handshake_hash);
      }

      const initKeys = initiator.split();
      const respKeys = responder.split();
      const empty = new Uint8Array(0);
      transport.forEach((entry, index) => {
        const fromInit = index % 2 === 0;
        const sender = fromInit ? initKeys.send : respKeys.send;
        const receiver = fromInit ? respKeys.receive : initKeys.receive;
        const ct = sender.encryptWithAd(empty, fromHex(entry.payload));
        expect(hex(ct)).toBe(entry.ciphertext);
        expect(hex(receiver.decryptWithAd(empty, ct))).toBe(entry.payload);
      });
    });
  }

  it("rejects replay, reflection, out-of-order frames, low-order keys, and nonce exhaustion", () => {
    const daemon = generateNoiseKeyPair();
    const prologue = new TextEncoder().encode("gomsoon-relay-e2ee/1");
    const empty = new Uint8Array(0);

    const init = createNoiseInitiator({ remoteStatic: daemon.publicKey, prologue });
    const resp = createNoiseResponder({ localStatic: daemon, prologue });
    resp.readMessage(init.writeMessage(empty));
    init.readMessage(resp.writeMessage(empty));
    const client = init.split();
    const server = resp.split();

    const c1 = client.send.encryptWithAd(empty, new Uint8Array([1, 2]));
    const c2 = client.send.encryptWithAd(empty, new Uint8Array([3, 4]));
    expect(server.receive.decryptWithAd(empty, c1)).toEqual(new Uint8Array([1, 2]));
    expect(() => server.receive.decryptWithAd(empty, c1)).toThrow(NoiseProtocolError);
    expect(server.receive.decryptWithAd(empty, c2)).toEqual(new Uint8Array([3, 4]));
    expect(() => client.receive.decryptWithAd(empty, c2)).toThrow(NoiseProtocolError);

    // Low-order remote ephemeral (all-zero) must be rejected
    const victim = createNoiseResponder({ localStatic: daemon, prologue });
    expect(() => victim.readMessage(new Uint8Array(32 + 16))).toThrow(NoiseProtocolError);

    // Nonce exhaustion stops encryption and decryption
    const MAX = (1n << 64n) - 1n;
    const key = new Uint8Array(32).fill(7);
    const s = new CipherState();
    const r = new CipherState();
    s.initializeKey(key.slice(), MAX - 1n);
    r.initializeKey(key.slice(), MAX - 1n);
    const last = s.encryptWithAd(empty, new Uint8Array([9]));
    expect(() => s.encryptWithAd(empty, new Uint8Array([10]))).toThrow("nonce exhausted");
    expect(Array.from(r.decryptWithAd(empty, last))).toEqual([9]);
    expect(() => r.decryptWithAd(empty, last)).toThrow("nonce exhausted");
  });
});
