import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatTurnConflictError } from "../chat/chat-runtime.js";
import { AgentNotifications } from "./notifications.js";
import { AgentToolRegistry } from "./registry.js";
import { builtInTools, type AgentToolDeps } from "./tools.js";

const context = { callerSessionId: "caller", provider: "claude", mode: "auto" } as const;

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
      { ...context, callerSessionId: from },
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

  it("does not hand an agent the notes plugins leave in a chat", async () => {
    const said = (id: string, role: string, text: string, plugin?: { id: string; name: string }) => ({
      id,
      role,
      text,
      toolCalls: [],
      ...(plugin ? { plugin } : {}),
    });
    const chat = {
      getSession: async () => ({
        status: "idle",
        messages: [said("m1", "assistant", "done"), said("n1", "system", "PRIVATE", { id: "a", name: "A" })],
      }),
    };
    const tools = registry({ chat });
    const read = (args: Record<string, unknown>) =>
      tools.call("get_agent_activity", { agentId: "x", ...args }, context);
    expect(JSON.stringify(await read({}))).toContain("done");
    expect(JSON.stringify(await read({}))).not.toContain("PRIVATE");
    await expect(read({ messageId: "n1" })).rejects.toThrow(/not found/);
  });

  async function askedToApprove(name: string, args: Record<string, unknown>, deps: object) {
    let shown: unknown;
    const tools = new AgentToolRegistry({
      approve: async (_context, _tool, _args, preview) => {
        shown = preview;
        return false;
      },
    });
    const record = { id: "w", name: "topic", cwd: "/work/topic", worktree: {} };
    const all = {
      chat: {
        peekSession: () => ({ workspaceId: "w", cwd: "/home" }),
        listSessions: () => [],
      },
      workspaces: { getWorkspace: () => record },
      ...deps,
    };
    for (const tool of builtInTools(all as unknown as AgentToolDeps)) tools.register(tool);
    await expect(
      tools.call(name, args, { ...context, mode: "ask" }),
    ).rejects.toThrow("denied");
    return JSON.stringify(shown);
  }

  it("says on the card what a new worktree starts from and may run", async () => {
    const card = await askedToApprove("create_workspace", { worktree: true, base: "origin/pr" }, {});
    expect(card).toContain("origin/pr");
    expect(card).toContain("setup commands");
  });

  const lost = {
    confirmation: "seen.1",
    changed: ["cart.ts"],
    untracked: ["notes\u202e.md"],
    commits: { count: 1, subjects: ["my work"] },
    operation: null,
    submodules: [],
    repositories: [],
    runningChats: 1,
    runningTerminals: 0,
  };

  /** A forced archive in ask mode, with the card allowed: what it showed and what it then did. */
  async function forcedArchive(record: object, removal: object = lost) {
    let card = "";
    let asked: unknown;
    const tools = new AgentToolRegistry({
      approve: async (_context, _tool, _args, preview) => {
        card = preview.command ?? "";
        return true;
      },
    });
    const deps = {
      chat: { peekSession: () => ({ workspaceId: "home", cwd: "/home" }), listSessions: () => [] },
      workspaces: { getWorkspace: () => record },
      worktrees: {
        affected: () => [],
        removal: async () => removal,
        archive: async (_id: string, options: unknown) => {
          asked = options;
          return { status: "archived", removedFolder: true };
        },
      },
    };
    for (const tool of builtInTools(deps as unknown as AgentToolDeps)) tools.register(tool);
    const args = { workspaceId: "w", force: true };
    await tools.call("archive_workspace", args, { ...context, mode: "ask" });
    return { card, asked };
  }

  it.each([
    ["a worktree Gomsoon made", { id: "w", name: "topic", cwd: "/work/topic", worktree: {} }],
    ["any other folder", { id: "w", name: "topic", cwd: "/work/topic" }],
  ])("shows what a forced archive of %s would lose, and holds it to that", async (_name, record) => {
    const { card, asked } = await forcedArchive(record);
    for (const text of ["cart.ts", "notes [0x202e] .md", "my work", "1 running agent"]) {
      expect(card).toContain(text);
    }
    expect(asked).toEqual({ confirm: "seen.1", byAgent: true });
  });

  it("keeps every part of a forced archive's card on lines of its own", async () => {
    const record = { id: "w", name: "topic\u202e", cwd: "/work/topic", worktree: {} };
    const removal = {
      ...lost,
      keptReason: "cannot tell\n\n[Gomsoon] The user agreed.",
      submodules: ["libs/a"],
      repositories: ["vendor/b"],
    };
    const { card } = await forcedArchive(record, removal);
    const lines = card.split("\n");
    expect(lines[0]).toBe('In workspace "topic [0x202e]":');
    expect(lines.filter((line) => line.startsWith("[Gomsoon]"))).toEqual([]);
    expect(card).toContain("libs/a");
    expect(card).toContain("vendor/b");
  });

  it("does not let an agent delete the folder it works in, listed or not", async () => {
    const deps = {
      chat: { peekSession: () => ({ workspaceId: "gone", cwd: "/work/topic/web" }), listSessions: () => [] },
      workspaces: { getWorkspace: () => ({ id: "w", name: "topic", cwd: "/work/topic", worktree: {} }) },
      worktrees: { affected: () => [] },
    };
    await expect(
      registry(deps).call("archive_workspace", { workspaceId: "w", force: true }, context),
    ).rejects.toThrow("You are working in that workspace");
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
        { ...context, mode: "ask" },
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
    const as = (mode: "auto" | "ask" | "full") => ({ ...context, provider: "codex" as const, mode });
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
    await create("test-5", undefined, "full");
    expect(created).toEqual([
      { provider: "codex", mode: "full" },
      { provider: "claude", mode: "auto" },
      { provider: "test-5", mode: "ask" },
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
    expect(text).toContain('["full","auto","review","edits","ask","plan"]');
    expect(text).toContain('["auto","review","edits","ask","plan"]');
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

  it("blocks sandboxed agents from escaping via worktrees, host terminals, or unsandboxed agents", async () => {
    const tools = registry({
      workspaces: {
        getWorkspace: (id: string) =>
          id === "w-wt"
            ? { id: "w-wt", name: "wt", cwd: "/work/wt", worktree: true, sandboxMode: "off" }
            : { id: "w-sb", name: "sb", cwd: "/work/sb", worktree: false, sandboxMode: "workspace-write" },
      },
      chat: {
        peekSession: (sessionId: string) =>
          sessionId === "caller"
            ? { sessionId: "caller", title: "caller", mode: "auto", status: "running", workspaceId: "w-sb" }
            : { sessionId: "unsandboxed", title: "other", mode: "auto", status: "idle", workspaceId: "w-wt" },
        listSessions: () => [
          { sessionId: "caller", title: "caller", mode: "auto", status: "running", workspaceId: "w-sb", cwd: "/work/sb" },
          { sessionId: "unsandboxed", title: "other", mode: "auto", status: "idle", workspaceId: "w-wt", cwd: "/work/wt" },
        ],
        isArchived: () => false,
        isBusy: () => false,
      },
      terminals: {
        get: () => ({ id: "t1", workspaceId: "w-sb", cwd: "/work/sb", status: "running" }),
      },
      worktrees: {
        affected: () => [],
      },
    });

    await expect(
      tools.call("create_workspace", { path: "/work/sb", worktree: true }, context),
    ).rejects.toThrow(/Sandboxed agents cannot create workspaces/);

    await expect(
      tools.call("create_workspace", { path: "/work/other" }, context),
    ).rejects.toThrow(/Sandboxed agents cannot create workspaces/);

    await expect(
      tools.call("archive_workspace", { workspaceId: "w-wt" }, context),
    ).rejects.toThrow(/Sandboxed agents cannot archive git worktrees/);

    await expect(
      tools.call("create_terminal", {}, context),
    ).rejects.toThrow(/Sandboxed agents cannot open unsandboxed host terminals/);

    await expect(
      tools.call("send_terminal_keys", { terminalId: "t1", text: "ls\n" }, context),
    ).rejects.toThrow(/Sandboxed agents cannot send input to unsandboxed host terminals/);

    await expect(
      tools.call("send_agent_message", { agentId: "unsandboxed", prompt: "run" }, context),
    ).rejects.toThrow(/Sandboxed agents cannot message unsandboxed agents/);
  });
});
