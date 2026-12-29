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

  it("reconnects instead of applying a patch after a missed update", async () => {
    const { connectDaemonWs } = await import("./api");
    const onChatEvent = vi.fn();
    client = connectDaemonWs({ onStatusChange() {}, onSessionsSnapshot() {}, onChatEvent });
    const socket = FakeWebSocket.instances[0]!;
    expect(socket.url).toContain("chatPatches=1");
    socket.receive({ type: "chat_patch", session: { sessionId: "one" }, serial: 3, base: 2,
      start: 0, tail: 0, insert: "[]" });
    expect(socket.readyState).toBe(3);
    expect(onChatEvent).not.toHaveBeenCalled();
  });

  it("forgets deleted chats on other devices", async () => {
    const { connectDaemonWs } = await import("./api");
    const onChatDeleted = vi.fn();
    client = connectDaemonWs({ onStatusChange() {}, onSessionsSnapshot() {}, onChatDeleted });
    FakeWebSocket.instances[0]!.receive({ type: "chat_session_deleted", sessionId: "chat-x" });
    expect(onChatDeleted).toHaveBeenCalledWith("chat-x");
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

describe("chat moves", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["project", null])("moves the same revision to %s", async projectId => {
    const { moveChatSession } = await import("./api");
    const session = { sessionId: "chat/1", revision: 8, projectId, messages: [{ text: "A" }] };
    const fetch = vi.fn().mockResolvedValue(Response.json({ session }));
    vi.stubGlobal("fetch", fetch);
    expect(await moveChatSession("chat/1", projectId, 7)).toEqual(session);
    expect(fetch).toHaveBeenCalledWith("/api/chat/sessions/chat%2F1/move", expect.objectContaining({
      method: "POST", body: JSON.stringify({ projectId, revision: 7 }),
    }));
  });

  it("surfaces a stale move without retrying it", async () => {
    const { moveChatSession } = await import("./api");
    const fetch = vi.fn().mockResolvedValue(Response.json({ error: "conflict" }, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await expect(moveChatSession("chat", null, 1)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("sidebar archive", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("requires a separate stop decision and restores without restarting", async () => {
    const { archiveChat, restoreArchivedChat } = await import("./api");
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ message: "This task is running" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await expect(archiveChat("c", false)).rejects.toMatchObject({ status: 409, message: "This task is running" });
    expect(fetch).toHaveBeenCalledTimes(1);
    await archiveChat("c", true);
    await restoreArchivedChat("c");
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)])).toEqual([
      ["/api/archive/chat", "POST", { sessionId: "c", stop: false }],
      ["/api/archive/chat", "POST", { sessionId: "c", stop: true }],
      ["/api/archive/restore", "POST", { sessionId: "c" }],
    ]);
  });

  it("sends the preview token with the same project members", async () => {
    const { previewRemoval, removeProject } = await import("./api");
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: "preview" }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const workspaceIds = ["one", "two"];
    const { token } = await previewRemoval(workspaceIds);
    await removeProject(workspaceIds, token);
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)])).toEqual([
      ["/api/archive/preview", "POST", { workspaceIds }],
      ["/api/archive/remove", "POST", { workspaceIds, token: "preview" }],
    ]);
  });
});

describe("custom agents", () => {
  it("leaves out malformed providers without losing other agents", async () => {
    const { fetchProviders } = await import("./api");
    const valid = { provider:"acp-9",available:true,enabled:true,binaryPath:null,models:[],discoveredAt:new Date().toISOString() };
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(Response.json({providers:[null, valid]})));
    expect(await fetchProviders()).toEqual([valid]);
  });

  afterEach(() => vi.unstubAllGlobals());

  const agent = {
    id: "acp-9", revision: 3, name: "Local agent", executable: "/opt/bin/agent",
    args: [], env: { API_TOKEN: null }, enabled: true,
  };

  it("lists and saves through one path, and learns the agents' names", async () => {
    const { fetchCustomAgents, saveCustomAgent } = await import("./api");
    const { providerName } = await import("./lib/provider-labels");
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ agents: [agent] }))
      .mockResolvedValueOnce(Response.json({ agents: [{ ...agent, name: "Renamed" }] }));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchCustomAgents()).toEqual([agent]);
    expect(providerName("acp-9")).toBe("Local agent");
    await saveCustomAgent({ ...agent, name: "Renamed" });
    expect(providerName("acp-9")).toBe("Renamed");
    expect(fetch.mock.calls[0]![0]).toBe("/api/custom-agents");
    expect(fetch.mock.calls[1]).toEqual([
      "/api/custom-agents",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ ...agent, name: "Renamed" }) }),
    ]);
  });

  it("takes display names from the provider list", async () => {
    const { fetchProviderCatalogs } = await import("./api");
    const { providerName } = await import("./lib/provider-labels");
    const providers = [{ provider: "acp-7", displayName: "From the host", enabled: true, available: true, binaryPath: null, models: [], discoveredAt: new Date().toISOString() }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ providers })));
    await fetchProviderCatalogs();
    expect(providerName("acp-7")).toBe("From the host");
  });
});

it("sends the selected revision for rewind and undo", async () => {
  const { rewindChat } = await import("./api");
  const fetch = vi.fn(async () => Response.json({ session: { revision: 13 } }));
  vi.stubGlobal("fetch", fetch);
  try {
    for (const body of [
      { messageId: "u1", revision: 11 },
      { undoToken: "88888888-9999-4111-8888-123456789012", revision: 12 },
    ]) {
      expect(await rewindChat("chat/a", body)).toEqual({ revision: 13 });
      expect(fetch).toHaveBeenLastCalledWith("/api/chat/sessions/chat%2Fa/rewind",
        expect.objectContaining({ method: "POST", body: JSON.stringify(body) }));
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("resuming a chat after a command change", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([false,true])("only retries with the reviewed version on consent (%s)", async (consent) => {
    const { sendChatTurn } = await import("./api");
    const confirm = vi.fn(() => consent);
    vi.stubGlobal("window", {confirm});
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({error:"command_changed",commandVersion:"revision"}, {status:409}))
      .mockResolvedValueOnce(Response.json({session:{sessionId:"chat"}}));
    vi.stubGlobal("fetch",fetch);
    const turn = sendChatTurn("chat", {prompt:"continue"});
    if (consent) {
      await expect(turn).resolves.toMatchObject({sessionId:"chat"});
      expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({prompt:"continue",confirmedCommand:"revision"});
    } else {
      await expect(turn).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});

describe("agent catalog", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("drops malformed paired-host statuses without losing valid entries", async () => {
    const { fetchAgentCatalog } = await import("./api");
    const valid = { id: "cursor", provider: "acp-1", enabled: true, available: false, builtin: false };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ agents: [null, valid] })));
    expect(await fetchAgentCatalog()).toEqual([valid]);
  });

  it("sends only a catalog id and an optional enabled flag", async () => {
    const { fetchAgentCatalog, updateAgentCatalog } = await import("./api");
    const fetch = vi.fn().mockImplementation(() => Response.json({ agents: [] }));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchAgentCatalog()).toEqual([]);
    await updateAgentCatalog("cursor");
    await updateAgentCatalog("cursor", false);
    expect(fetch.mock.calls.map(([url, init]) => [url, init.method ?? "GET", init.body])).toEqual([
      ["/api/agent-catalog", "GET", undefined],
      ["/api/agent-catalog", "POST", '{"id":"cursor"}'],
      ["/api/agent-catalog", "POST", '{"id":"cursor","enabled":false}'],
    ]);
  });
});
