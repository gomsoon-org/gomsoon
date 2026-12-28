import { describe, expect, it, vi } from "vitest";
import type { ChatSessionState, DaemonConfig } from "@gomsoon/protocol";
import { PluginBridge, eventsForChat, type PluginBridgeDeps } from "./bridge.js";

const STATE: ChatSessionState = {
  sessionId: "chat-1",
  workspaceId: "ws-1",
  provider: "claude",
  title: "Fix it",
  cwd: "/repo",
  mode: "auto",
  status: "idle",
  revision: 0,
  pendingPermissions: [],
  messages: [],
  transcriptTruncated: false,
  updatedAt: "2026-12-24T00:00:00.000Z",
};

function bridge(overrides: Partial<PluginBridgeDeps> = {}) {
  let now = 0;
  const notify = vi.fn(async () => ({ status: "sent" as const }));
  const chat = {
    listSessionSummaries: () => [STATE],
    peekSession: () => STATE,
    isArchived: () => false,
    addPluginNote: vi.fn(async () => {}),
    createSession: vi.fn(async (request: { provider: string; mode?: string; model?: string }) => ({
      ...STATE,
      sessionId: "chat-2",
      provider: request.provider as ChatSessionState["provider"],
      ...(request.model ? { model: request.model } : {}),
    })),
    sendTurn: vi.fn(async (sessionId: string) => ({ session: { ...STATE, sessionId }, turnId: "t" })),
  };
  const workspaces = {
    listWorkspaces: () => [{ id: "ws-1", name: "repo", cwd: "/repo", createdAt: "", updatedAt: "" }],
    getWorkspace: (id: string) => (id === "ws-1" ? { id, name: "repo", cwd: "/repo", createdAt: "", updatedAt: "" } : null),
    createWorkspace: vi.fn(async ({ cwd }: { cwd: string }) => ({
      workspace: { id: "ws-new", name: "new", cwd, createdAt: "", updatedAt: "" },
      created: true,
    })),
  };
  const created = new PluginBridge({
    chat: chat as unknown as PluginBridgeDeps["chat"],
    workspaces: workspaces as unknown as PluginBridgeDeps["workspaces"],
    providers: { discoverAll: async () => [] },
    data: { read: async () => undefined, write: async () => {}, remove: async () => {}, removeAll: async () => {} },
    getConfig: () => ({ providers: {} }) as unknown as DaemonConfig,
    pluginName: () => "Mailer",
    notify,
    now: () => now,
    ...overrides,
  });
  return { bridge: created, notify, chat, workspaces, tick: (ms: number) => (now += ms) };
}

describe("plugin calls", () => {
  it("leaves a note under the plugin's own name", async () => {
    const { bridge: calls, chat } = bridge();
    await calls.handle("mailer", "agents.note", { agentId: "chat-1", text: "Sent", key: "a", plugin: "other" });
    expect(chat.addPluginNote).toHaveBeenCalledWith("chat-1", { id: "mailer", name: "Mailer" }, { text: "Sent", key: "a" });
    await expect(calls.handle("mailer", "agents.note", { agentId: "chat-1", text: " " })).rejects.toThrow("text is empty");
  });

  it("cuts a notification to 160 and 500 characters", async () => {
    const { bridge: calls, notify } = bridge();
    await calls.handle("p", "notify", { title: "t".repeat(300), body: "b".repeat(900) });
    const sent = (notify.mock.calls[0] as unknown as [{ title: string; body: string }])[0];
    expect(sent.title).toHaveLength(160);
    expect(sent.body).toHaveLength(500);
  });

  it("drops a notification whose key was sent in the last minute", async () => {
    const { bridge: calls, tick } = bridge();
    const note = { title: "Build", body: "done", key: "build" };
    await expect(calls.handle("p", "notify", note)).resolves.toEqual({ status: "sent" });
    await expect(calls.handle("p", "notify", note)).resolves.toEqual({ status: "deduplicated" });
    await expect(calls.handle("other", "notify", note)).resolves.toEqual({ status: "sent" });
    tick(60_000);
    await expect(calls.handle("p", "notify", note)).resolves.toEqual({ status: "sent" });
  });

  it("lets a plugin send ten notifications at once, then one every six seconds", async () => {
    const { bridge: calls, tick } = bridge();
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await calls.handle("p", "notify", { title: `n${i}`, body: "" }));
    expect(results.filter((result) => (result as { status: string }).status === "sent")).toHaveLength(10);
    expect(results[10]).toEqual({ status: "rate_limited" });
    tick(5_999);
    await expect(calls.handle("p", "notify", { title: "x", body: "" })).resolves.toEqual({ status: "rate_limited" });
    tick(1);
    await expect(calls.handle("p", "notify", { title: "x", body: "" })).resolves.toEqual({ status: "sent" });
  });

  it("starts an agent in a new folder, in the provider's own starting mode unless told otherwise", async () => {
    const { bridge: calls, chat, workspaces } = bridge();
    const agent = await calls.handle("p", "agents.start", { directory: "/elsewhere", prompt: "Do it" });
    expect(workspaces.createWorkspace).toHaveBeenCalledWith({ cwd: "/elsewhere" });
    expect(chat.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-new", provider: "claude", mode: "review" }),
    );
    expect(chat.sendTurn).toHaveBeenCalledWith("chat-2", expect.objectContaining({ prompt: "Do it", mode: "review" }));
    expect(agent).toMatchObject({ id: "chat-2", directory: "/repo" });
  });

  it("passes a runtime provider through to the host in ask mode", async () => {
    const { bridge: calls, chat } = bridge();
    await calls.handle("p", "agents.start", { directory: "/elsewhere", provider: "test-5", prompt: "Do it" });
    expect(chat.createSession).toHaveBeenCalledWith(expect.objectContaining({ provider: "test-5", mode: "ask" }));
  });

  it("refuses bad arguments with a message for the plugin", async () => {
    const { bridge: calls } = bridge();
    await expect(calls.handle("p", "agents.start", { prompt: "x" })).rejects.toThrow(
      "Give workspaceId or directory, not both",
    );
    await expect(calls.handle("p", "agents.start", { workspaceId: "nope", prompt: "x" })).rejects.toThrow(
      "Workspace not found: nope",
    );
    await expect(calls.handle("p", "agents.start", { workspaceId: "ws-1", prompt: "x", mode: "god" })).rejects.toThrow(
      /mode/,
    );
    await expect(calls.handle("p", "workspaces.add", { directory: "relative" })).rejects.toThrow(/absolute/);
    await expect(calls.handle("p", "nothing", {})).rejects.toThrow("Unknown call: nothing");
  });

  it("lists providers with backward-compatible modes alongside modeDetails and defaultMode", async () => {
    const { bridge: calls } = bridge({
      providers: {
        discoverAll: async () => [
          {
            provider: "claude",
            enabled: true,
            available: true,
            binaryPath: "/usr/local/bin/claude",
            models: [
              {
                id: "claude-opus-5-6",
                label: "Opus 5.6",
                provider: "claude",
                isDefault: true,
                supportsReasoningEffort: true,
                reasoningLevels: ["low", "medium", "high"],
              },
            ],
            discoveredAt: "2026-12-27T00:00:00.000Z",
          },
          {
            provider: "codex",
            enabled: true,
            available: true,
            binaryPath: "/usr/local/bin/codex",
            models: [
              {
                id: "gpt-6",
                label: "GPT-6",
                provider: "codex",
                isDefault: true,
                supportsReasoningEffort: true,
                reasoningLevels: ["medium", "high"],
              },
            ],
            discoveredAt: "2026-12-27T00:00:00.000Z",
          },
        ],
      },
    });
    const list = (await calls.handle("p", "providers.list", {})) as Array<{
      id: string;
      modes: string[];
      modeDetails: Array<{ id: string; name: string; detail: string; unrestricted: boolean }>;
      defaultMode: string;
    }>;
    const claude = list.find((item) => item.id === "claude")!;
    expect(claude.modes).toEqual(["auto", "review", "edits", "ask", "plan"]);
    expect(claude.defaultMode).toBe("review");
    expect(claude.modeDetails.map((m) => [m.id, m.name, m.unrestricted])).toEqual([
      ["plan", "Plan", false],
      ["ask", "Manual", false],
      ["edits", "Accept edits", false],
      ["review", "Auto", false],
      ["auto", "Bypass permissions", true],
    ]);
    for (const m of claude.modeDetails) expect(m.detail).not.toBe("");

    const codex = list.find((item) => item.id === "codex")!;
    expect(codex.modes).toEqual(["full", "auto", "review", "edits", "ask", "plan"]);
    expect(codex.defaultMode).toBe("edits");
    expect(codex.modeDetails.map((m) => [m.id, m.name, m.unrestricted])).toEqual([
      ["plan", "Plan", false],
      ["edits", "Default permissions", false],
      ["review", "Auto-review", false],
      ["full", "Full access", true],
    ]);
  });

  it("falls back from Claude review mode to ask when the chosen model does not support auto mode", async () => {
    const { bridge: calls, chat } = bridge({
      providers: {
        discoverAll: async () => [
          {
            provider: "claude",
            enabled: true,
            available: true,
            binaryPath: "/usr/local/bin/claude",
            models: [
              {
                id: "claude-haiku-5-5",
                label: "Haiku 5.5",
                provider: "claude",
                isDefault: false,
                supportsReasoningEffort: false,
                reasoningLevels: [],
                supportsAutoMode: false,
              },
            ],
            discoveredAt: "2026-12-27T00:00:00.000Z",
          },
        ],
      },
    });
    await calls.handle("p", "agents.start", {
      workspaceId: "ws-1",
      provider: "claude",
      model: "claude-haiku-5-5",
      mode: "review",
      prompt: "Do it",
    });
    expect(chat.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "claude", model: "claude-haiku-5-5", mode: "ask" }),
    );
    expect(chat.sendTurn).toHaveBeenCalledWith("chat-2", expect.objectContaining({ mode: "ask" }));
  });

  it("turns chat events into plugin events", () => {
    const events = eventsForChat(
      { type: "chat_turn_finished", sessionId: "chat-1", turnId: "t", status: "error", error: "boom", revision: 1 },
      () => STATE,
    );
    expect(events).toEqual([
      {
        name: "agent.turn.finished",
        payload: { agent: expect.objectContaining({ id: "chat-1", directory: "/repo" }), outcome: "error", error: "boom" },
      },
    ]);
  });
});
