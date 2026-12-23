import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatTurnConflictError } from "../chat/chat-runtime.js";
import { AgentNotifications } from "./notifications.js";
import { AgentToolRegistry } from "./registry.js";
import { builtInTools, type AgentToolDeps } from "./tools.js";

const context = { callerSessionId: "caller", mode: "auto" as const };

function registry(deps: Record<string, unknown>) {
  const tools = new AgentToolRegistry({ approve: async () => true });
  for (const tool of builtInTools(deps as unknown as AgentToolDeps)) tools.register(tool);
  return tools;
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

/** The real notification state, with chats that only record what they are sent. */
async function messaging(busy: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-tools-"));
  dirs.push(dir);
  const sent: string[] = [];
  const chat = {
    peekSession: (sessionId: string) => ({
      sessionId,
      title: sessionId,
      mode: "auto",
      status: "idle",
    }),
    isArchived: () => false,
    sendTurn: async (sessionId: string, input: { prompt: string }) => {
      if (busy.includes(sessionId)) throw new ChatTurnConflictError("busy");
      sent.push(input.prompt);
    },
  };
  const notifications = await AgentNotifications.load(join(dir, "agent-tools.json"), {
    describe: () => null,
    isBusy: () => true,
    deliver: async () => undefined,
  });
  const tools = registry({ chat, notifications });
  const send = (from: string, to: string) =>
    tools.call(
      "send_agent_message",
      { agentId: to, prompt: "hi" },
      { callerSessionId: from, mode: "auto" },
    );
  return { notifications, send, sent };
}

describe("built-in tools", () => {
  it("tells an asked agent that a message would count as its answer, and then that it did", async () => {
    const { notifications, send, sent } = await messaging();
    await notifications.watch({ watcherId: "parent", agentId: "child", turnId: "turn-c" });
    const asked = await send("child", "parent");
    expect(sent[0]).toContain("To answer now, use send_agent_message");
    expect(JSON.stringify(asked)).not.toContain("will not be sent");
    const answered = await send("parent", "child");
    expect(sent[0]).toContain("If you start or message another agent in this turn");
    expect(sent[1]).toContain("If you are still waiting for other agents");
    expect(sent[1]).not.toContain("To answer now");
    expect(JSON.stringify(answered)).toContain("will not be sent");
  });

  it("tells a sender to reply at the end of its turn when the busy agent waits for it", async () => {
    const { notifications, send } = await messaging(["parent"]);
    await expect(send("child", "parent")).rejects.toThrow(/Cancel it first/);
    await notifications.watch({ watcherId: "parent", agentId: "child", turnId: "turn-c" });
    await expect(send("child", "parent")).rejects.toThrow(/waiting for your reply/);
  });

  it("shows every line and invisible character of terminal input on the approval card", async () => {
    let command = "";
    const tools = new AgentToolRegistry({
      approve: async (_context, _tool, _args, preview) => {
        command = preview.command ?? "";
        return false;
      },
    });
    const deps = { terminals: { get: () => ({ id: "t1", cwd: "/work" }), list: () => [] } };
    for (const tool of builtInTools(deps as unknown as AgentToolDeps)) tools.register(tool);
    await tools
      .call(
        "send_terminal_keys",
        { terminalId: "t1", text: "ls\r\necho a\nrm \u202eb\u2028c" },
        { callerSessionId: "caller", mode: "ask" },
      )
      .catch(() => undefined);
    expect(command).toBe("ls [enter]\necho a [newline]\nrm  [0x202e] b [0x2028] c");
  });

  it("does not send to an agent that waits for quota, which would cancel its task", async () => {
    let sent = 0;
    const watched: string[] = [];
    const tools = registry({
      chat: {
        peekSession: (sessionId: string) => ({
          sessionId,
          title: sessionId,
          mode: "auto",
          status: "waiting_for_quota",
        }),
        isArchived: () => false,
        sendTurn: async () => (sent += 1),
      },
      notifications: {
        isQuestion: () => false,
        expectsReplyFrom: () => false,
        watch: async () => void watched.push("watch"),
        unwatchTurn: async () => void watched.pop(),
      } as unknown as AgentNotifications,
    });
    await expect(
      tools.call("send_agent_message", { agentId: "other", prompt: "hi" }, context),
    ).rejects.toThrow(/busy/);
    expect(sent).toBe(0);
    expect(watched).toEqual([]);
  });

  it("says when an agent that waits for quota will resume", async () => {
    const resumeAt = "2026-01-01T05:00:00.000Z";
    const tools = registry({
      chat: {
        getSession: async (sessionId: string) => ({
          sessionId,
          title: sessionId,
          status: "waiting_for_quota",
          quotaWait: { resumeAt },
          pendingPermissions: [],
        }),
        isArchived: () => false,
      },
    });
    const result = await tools.call("get_agent_status", { agentId: "other" }, context);
    expect(JSON.stringify(result)).toContain(resumeAt);
  });

  it("never lets a chat start or drive an agent with more access than its own", async () => {
    const created: Array<{ provider: string; mode: string }> = [];
    let targetMode = "full";
    const tools = registry({
      getConfig: () => ({}),
      workspaces: { getWorkspace: () => ({ id: "w", cwd: "/work" }) },
      chat: {
        peekSession: (sessionId: string) => ({
          sessionId,
          title: sessionId,
          mode: targetMode,
          status: "idle",
          workspaceId: "w",
        }),
        isArchived: () => false,
        createSession: async (request: { provider: string; mode: string }) => {
          created.push({ provider: request.provider, mode: request.mode });
          return { sessionId: "new", provider: request.provider, mode: request.mode };
        },
        sendTurn: async () => undefined,
      },
      notifications: {
        isQuestion: () => false,
        answered: async () => false,
        watch: async () => undefined,
        unwatchTurn: async () => undefined,
        expectsReplyFrom: () => false,
      } as unknown as AgentNotifications,
    });
    const as = (mode: "auto" | "ask" | "full") => ({ callerSessionId: "caller", mode });
    const create = (provider: string, mode: string | undefined, caller: "auto" | "ask" | "full") =>
      tools.call("create_agent", { provider, prompt: "go", ...(mode ? { mode } : {}) }, as(caller));

    await expect(create("codex", "full", "auto")).rejects.toThrow(/cannot run in full mode/);
    await expect(create("codex", "full", "ask")).rejects.toThrow(/cannot run in full mode/);
    await expect(
      tools.call("send_agent_message", { agentId: "other", prompt: "hi" }, as("auto")),
    ).rejects.toThrow(/cannot run in full mode/);
    expect(created).toEqual([]);

    await create("codex", undefined, "full");
    // Claude's auto mode is already unrestricted, so it has no separate full access.
    await create("claude", undefined, "full");
    expect(created).toEqual([
      { provider: "codex", mode: "full" },
      { provider: "claude", mode: "auto" },
    ]);
    await tools.call("send_agent_message", { agentId: "other", prompt: "hi" }, as("full"));
    targetMode = "auto";
    await tools.call("send_agent_message", { agentId: "other", prompt: "hi" }, as("auto"));
  });

  it("lists the access modes each provider has", async () => {
    const tools = registry({
      getConfig: () => ({ catalogRefreshTimeoutMs: 1 }),
      providers: {
        discoverAll: async () =>
          ["claude", "codex"].map((provider) => ({ provider, available: true, models: [] })),
      },
    });
    const result = JSON.parse(JSON.stringify(await tools.call("list_providers", {}, context)));
    const text = JSON.stringify(result);
    expect(text).toContain('["full","auto","ask","plan"]');
    expect(text).toContain('["auto","ask","plan"]');
  });

  it("says why a provider could not be listed", async () => {
    let timeout = 0;
    const tools = registry({
      getConfig: () => ({ catalogRefreshTimeoutMs: 1234 }),
      providers: {
        discoverAll: async (options: { timeoutMs: number }) => {
          timeout = options.timeoutMs;
          return [
            {
              provider: "codex",
              available: false,
              models: [],
              error: { code: "timeout", message: "Codex did not answer in time" },
            },
          ];
        },
      },
    });
    const result = await tools.call("list_providers", {}, context);
    expect(JSON.stringify(result)).toContain("Codex did not answer in time");
    expect(timeout).toBe(1234);
  });
});
