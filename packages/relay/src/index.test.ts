import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startRelay, type RunningRelay } from "./index.js";

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

describe("@gomsoon/relay", () => {
  let relay: RunningRelay | undefined;

  afterEach(async () => {
    if (relay) {
      await relay.close();
      relay = undefined;
    }
  });

  it("forwards binary frames between daemon and client and enforces client cap", async () => {
    relay = await startRelay({ host: "127.0.0.1", port: 0, maxClientsPerRoute: 1 });
    const base = `ws://${relay.host}:${relay.port}/relay?route=route_test_123456`;

    const daemonWs = new WebSocket(`${base}&role=daemon`);
    const clientWs = new WebSocket(`${base}&role=client`);
    await Promise.all([waitForOpen(daemonWs), waitForOpen(clientWs)]);

    const receivedAtDaemon = new Promise<Buffer>((resolve) => {
      daemonWs.once("message", (data) => resolve(Buffer.from(data as Buffer)));
    });
    const receivedAtClient = new Promise<Buffer>((resolve) => {
      clientWs.once("message", (data) => resolve(Buffer.from(data as Buffer)));
    });

    clientWs.send(Buffer.from("ciphertext-1"));
    expect((await receivedAtDaemon).toString()).toBe("ciphertext-1");

    daemonWs.send(Buffer.from("ciphertext-2"));
    expect((await receivedAtClient).toString()).toBe("ciphertext-2");

    const extraClient = new WebSocket(`${base}&role=client`);
    const closeCode = await new Promise<number>((resolve) => {
      extraClient.once("close", (code) => resolve(code));
    });
    expect(closeCode).toBe(1013);

    daemonWs.close();
    clientWs.close();
  });
});
