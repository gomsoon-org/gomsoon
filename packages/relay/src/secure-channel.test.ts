import { describe, expect, it } from "vitest";
import {
  PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE,
  PROTECTED_RECORD_FAILED_CLOSE_CODE,
  SecureChannelRejectedError,
  exportPublicKey,
  generateKeyPair,
  openClientSecureChannel,
  openDaemonSecureChannel,
  type Transport,
  type TransportMessage,
} from "./e2ee.js";

function createLinkedTransports() {
  let closed = false;
  const a: Transport = {
    send(data) {
      if (closed) return;
      const msg: TransportMessage =
        typeof data === "string"
          ? data
          : data instanceof ArrayBuffer
            ? data.slice(0)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
      queueMicrotask(() => {
        if (!closed) b.onmessage?.(msg);
      });
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      queueMicrotask(() => {
        a.onclose?.(code, reason);
        b.onclose?.(code, reason);
      });
    },
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  const b: Transport = {
    send(data) {
      if (closed) return;
      const msg: TransportMessage =
        typeof data === "string"
          ? data
          : data instanceof ArrayBuffer
            ? data.slice(0)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
      queueMicrotask(() => {
        if (!closed) a.onmessage?.(msg);
      });
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      queueMicrotask(() => {
        b.onclose?.(code, reason);
        a.onclose?.(code, reason);
      });
    },
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  return { clientTransport: a, daemonTransport: b };
}

describe("secure-channel (Noise_NK_25519_ChaChaPoly_SHA256)", () => {
  it("completes Noise_NK handshake, encrypts text and binary bidirectionally, and flushes queued sends", async () => {
    const daemonKeyPair = generateKeyPair();
    const { clientTransport, daemonTransport } = createLinkedTransports();

    const daemonReceived: Array<string | ArrayBuffer> = [];
    const clientReceived: Array<string | ArrayBuffer> = [];

    const daemonChannelPromise = openDaemonSecureChannel(daemonTransport, {
      daemonKeyPair,
      events: {
        onmessage: (data) => daemonReceived.push(data),
      },
    });

    const clientOpened = new Promise<void>((resolve) => {
      void openClientSecureChannel(clientTransport, {
        daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
        events: {
          onopen: () => resolve(),
          onmessage: (data) => clientReceived.push(data),
        },
      }).then((ch) => {
        // Queue message before handshake finishes
        void ch.send("early-message");
      });
    });

    const [daemonChannel] = await Promise.all([daemonChannelPromise, clientOpened]);
    await new Promise((r) => setTimeout(r, 20));
    expect(daemonReceived).toEqual(["early-message"]);

    await daemonChannel.send("from-daemon");
    const bin = new Uint8Array([10, 20, 30, 40]).buffer;
    await daemonChannel.send(bin);
    await new Promise((r) => setTimeout(r, 20));

    expect(clientReceived[0]).toBe("from-daemon");
    expect(new Uint8Array(clientReceived[1] as ArrayBuffer)).toEqual(new Uint8Array([10, 20, 30, 40]));
    daemonChannel.close();
  });

  it("rejects wrong daemon public key and closes with handshake failure code", async () => {
    const realDaemon = generateKeyPair();
    const wrongDaemon = generateKeyPair();
    const { clientTransport, daemonTransport } = createLinkedTransports();

    const clientClose = new Promise<number>((resolve) => {
      void openClientSecureChannel(clientTransport, {
        daemonPublicKeyB64: exportPublicKey(wrongDaemon.publicKey),
        events: { onclose: (code) => resolve(code) },
      });
    });

    await expect(
      openDaemonSecureChannel(daemonTransport, { daemonKeyPair: realDaemon }),
    ).rejects.toBeInstanceOf(SecureChannelRejectedError);

    const code = await clientClose;
    expect([1008, PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE]).toContain(code);
  });

  it("closes client with PROTECTED_RECORD_FAILED_CLOSE_CODE on tampered ciphertext", async () => {
    const daemonKeyPair = generateKeyPair();
    const { clientTransport, daemonTransport } = createLinkedTransports();

    const clientClose = new Promise<number>((resolve) => {
      const daemonReady = openDaemonSecureChannel(daemonTransport, { daemonKeyPair });
      void openClientSecureChannel(clientTransport, {
        daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
        events: {
          onopen: async () => {
            await daemonReady;
            // Inject corrupted binary frame directly into client transport
            clientTransport.onmessage?.(new Uint8Array([0, 24, 1, 2, 3, 4, 5, 6]).buffer);
          },
          onclose: (code) => resolve(code),
        },
      });
    });

    expect(await clientClose).toBe(PROTECTED_RECORD_FAILED_CLOSE_CODE);
  });

  it("ignores exact duplicate e2ee_hello retransmissions after open without closing the channel", async () => {
    const daemonKeyPair = generateKeyPair();
    const { clientTransport, daemonTransport } = createLinkedTransports();
    const seenHelloTexts: string[] = [];
    const origSend = clientTransport.send.bind(clientTransport);
    clientTransport.send = (data) => {
      if (typeof data === "string" && data.includes("e2ee_hello")) {
        seenHelloTexts.push(data);
      }
      return origSend(data);
    };

    const daemonReceived: Array<string | ArrayBuffer> = [];
    const daemonPromise = openDaemonSecureChannel(daemonTransport, {
      daemonKeyPair,
      events: { onmessage: (d) => daemonReceived.push(d) },
    });

    const client = await openClientSecureChannel(clientTransport, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    });
    const daemonChannel = await daemonPromise;
    await new Promise<void>((r) => client.onTransitionToOpen(r));

    // Simulate a delayed duplicate hello arriving at daemon after handshake already completed
    expect(seenHelloTexts.length).toBeGreaterThanOrEqual(1);
    daemonTransport.onmessage?.(seenHelloTexts[0]!);
    await client.send("still-alive");
    await new Promise((r) => setTimeout(r, 20));

    expect(daemonChannel.isOpen()).toBe(true);
    expect(daemonReceived).toEqual(["still-alive"]);
    daemonChannel.close();
  });
});
