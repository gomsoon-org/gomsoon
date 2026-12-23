import type { DaemonWsClient } from "./api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeWebSocket extends EventTarget {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
  receive(message: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}

describe("connectDaemonWs", () => {
  let client: DaemonWsClient | undefined;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.resetModules();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "127.0.0.1:7420" },
      addEventListener: () => {},
      setTimeout,
      clearTimeout,
    });
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    vi.unstubAllGlobals();
  });

  it("delivers paired devices and the session snapshot from the same hello frame", async () => {
    const { connectDaemonWs } = await import("./api");
    const devices = [{ id: "d1", name: "Phone" }];
    const onPairedDevicesInit = vi.fn();
    const onPairedDevicesUpdated = vi.fn();
    const onRelayStatusUpdated = vi.fn();
    const onSessionsSnapshot = vi.fn();
    client = connectDaemonWs({
      onStatusChange: () => {},
      onSessionsSnapshot,
      onPairedDevicesInit,
      onPairedDevicesUpdated,
      onRelayStatusUpdated,
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    const socket = FakeWebSocket.instances[0]!;

    socket.receive({
      type: "hello",
      workspaces: [],
      importedSessions: [],
      chatSessions: [],
      pairedDevices: devices,
    });
    expect(onSessionsSnapshot).toHaveBeenCalledOnce();
    expect(onPairedDevicesInit).toHaveBeenCalledWith(devices);
    expect(onPairedDevicesUpdated).not.toHaveBeenCalled();

    socket.receive({ type: "paired_devices_updated", pairedDevices: [] });
    expect(onPairedDevicesUpdated).toHaveBeenCalledWith([]);
    socket.receive({ type: "relay_status_updated", relayStatus: { status: "connected" } });
    expect(onRelayStatusUpdated).toHaveBeenCalledWith({ status: "connected" });
  });

  it("delivers accounts, paired devices, and sessions from the same hello frame", async () => {
    const { connectDaemonWs } = await import("./api");
    const onAccountsHello = vi.fn();
    const onAccountsUpdated = vi.fn();
    const onPairedDevicesInit = vi.fn();
    const onSessionsSnapshot = vi.fn();
    client = connectDaemonWs({
      onStatusChange: () => {},
      onSessionsSnapshot,
      onPairedDevicesInit,
      onAccountsHello,
      onAccountsUpdated,
    });
    const socket = FakeWebSocket.instances[0]!;
    socket.receive({
      type: "hello",
      workspaces: [],
      importedSessions: [],
      pairedDevices: [],
      accounts: { version: 1 },
      onboardingSessions: [],
    });
    expect(onAccountsHello).toHaveBeenCalledOnce();
    expect(onPairedDevicesInit).toHaveBeenCalledWith([]);
    expect(onSessionsSnapshot).toHaveBeenCalledOnce();
    socket.receive({ type: "accounts_updated", accounts: { version: 2 } });
    expect(onAccountsUpdated).toHaveBeenCalledWith({ version: 2 });
  });
});
