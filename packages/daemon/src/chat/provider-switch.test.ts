import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoffs, handoffCommand } from "./handoff.js";
import { afterEach, vi, describe, expect, it } from "vitest";
import { DaemonConfigSchema, SendTurnRequestSchema, type SendTurnRequest } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "./chat-runtime.js";

const dirs: string[] = [];
const runtimes: ChatRuntimeManager[] = [];
const SECRET = "fake-fake-fake-fake";

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.dispose();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

/** Claude Code, Codex and an ACP agent in one: writes down what it gets and answers each prompt. */
const FAKE = (dir: string) => `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
const say = (message) => console.log(JSON.stringify(message));
const log = (entry) => appendFileSync(${JSON.stringify(join(dir, "log.ndjson"))}, JSON.stringify(entry) + "\\n");
const control = (name) => existsSync(${JSON.stringify(dir)} + "/" + name) ? readFileSync(${JSON.stringify(dir)} + "/" + name, "utf8") : null;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (args.includes("--print")) {
    if (msg.type !== "user") return;
    const prompt = msg.message.content.map ? msg.message.content.map((c) => c.text ?? "").join("") : msg.message.content;
    const final = prompt.includes("Gomsoon handoff.") ? control("claude-final") : null;
    const asked = args[args.indexOf("--permission-mode") + 1];
    log({ provider: "claude", args, prompt });
    say({ type: "system", subtype: "init", session_id: "claude-1", permissionMode: control("reported-mode") ?? (asked === "manual" ? "default" : asked) });
    say({ type: "assistant", message: { content: [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "cat notes.txt" } },
      { type: "text", text: (final ? "Checking the worktree." : null) ?? control("brief") ?? "claude answer" },
    ] } });
    say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "notes say PINEAPPLE ${SECRET}" }] } });
    if (final) say({ type: "assistant", message: { content: [{ type: "text", text: final }] } });
    say({ type: "result", result: final, subtype: "success", is_error: false, session_id: "claude-1" });
    process.exit(0);
  }
  if (args.includes("app-server")) {
    if (msg.method === "initialize") return say({ id: msg.id, result: {} });
    if (msg.method?.startsWith("thread/")) {
      log({ provider: "codex", method: msg.method, params: msg.params });
      return say({ id: msg.id, result: { thread: { id: "codex-1" }, model: "gpt-x", reasoningEffort: "low", ...(control("codex-policy") ? { approvalPolicy: control("codex-policy") } : {}) } });
    }
    if (msg.method === "turn/start") {
      log({ provider: "codex", method: msg.method, prompt: msg.params.input.map((i) => i.text ?? "").join("") });
      if (control("codex-fails")) return say({ id: msg.id, error: { message: "bad model" } });
      say({ id: msg.id, result: { turn: { id: "turn-1" } } });
      say({ method: "item/agentMessage/delta", params: { delta: control("ready") ?? "codex answer" } });
      if (control("codex-final")) {
        const item = { type: "agentMessage", phase: "final_answer", text: control("codex-final") };
        say({ method: "item/agentMessage/delta", params: { delta: item.text } });
        say({ method: "item/completed", params: { item } });
      }
      say({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
      process.exit(0);
    }
    return;
  }
  const modes = control("no-modes") ? {} : { modes: { currentModeId: "default", availableModes: [] } };
  if (msg.method === "initialize") return say({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: {} } });
  if (msg.method === "session/new") return say({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-1", ...modes } });
  if (msg.method === "session/set_mode") {
    log({ provider: "acp", args, mode: msg.params.modeId });
    if (control("refuse-mode")) return say({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown mode" } });
    return say({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/prompt") {
    log({ provider: "acp", args, prompt: msg.params.prompt.map((p) => p.text ?? "").join("") });
    say({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    process.exit(0);
  }
  if (msg.id !== undefined) say({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

interface Entry {
  provider: string;
  method?: string;
  args?: string[];
  mode?: string;
  prompt?: string;
}

async function setup(agentTools?: import("./chat-runtime.js").ChatRuntimeOptions["agentTools"]) {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-switch-"));
  dirs.push(dir);
  const cli = join(dir, "fake.mjs");
  await writeFile(cli, FAKE(dir));
  await chmod(cli, 0o755);
  const cwd = join(dir, "repo");
  await mkdir(cwd);
  const start = async () => {
    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"), agentTools,
      supportsSpeed: async (provider, model, speed) => provider === "claude" && model === "opus" && speed === "fast",
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: {
            claude: { command: cli },
            codex: { command: cli },
            antigravity: { command: cli },
            gemini: { command: cli },
          },
          providerEnv: { claude: { ANTHROPIC_API_KEY: SECRET, SOME_SWITCH: "notes" } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id, name: "repo", cwd, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);
    return runtime;
  };
  const runtime = await start();
  const log = async (): Promise<Entry[]> =>
    (await readFile(join(dir, "log.ndjson"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  const prompts = async () => (await log()).filter((entry) => entry.prompt !== undefined);
  const turn = async (sessionId: string, request: Partial<SendTurnRequest>, on = runtime) => {
    await on.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go", ...request }), { noWiderAccess: true });
    await on.waitForIdle(sessionId);
    return on.peekSession(sessionId)!;
  };
  const control = (name: string, value = "1") => writeFile(join(dir, name), value);
  return { runtime, start, turn, log, prompts, control, dir };
}

describe("moving a chat to another provider", () => {
  it("hands over the conversation with what tools returned, once, without the secrets", async () => {
    const { runtime, turn, prompts } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", model: "opus", reasoningEffort: "high" });
    await runtime.updateSessionGoal(
      sessionId,
      {
        goal: "Ship webhook retry guard",
        steps: [
          { content: "Inspect schema", status: "completed" },
          { content: "Add retry guard", status: "in_progress" },
        ],
      },
      "agent",
    );
    await turn(sessionId, { prompt: "read my notes" });

    const seen = { provider: "claude", mode: "review" } as const;
    const moved = await turn(sessionId, { prompt: "and now?", provider: "codex", mode: "edits", seen });
    expect(moved).toMatchObject({ status: "idle", provider: "codex", mode: "edits", nativeId: "codex-1" });
    expect(moved.sessionGoal?.goal).toBe("Ship webhook retry guard");
    expect(moved.sessionGoal?.steps).toHaveLength(2);
    // The other provider's model and effort do not come along.
    expect(moved).toMatchObject({ model: "gpt-x", reasoningEffort: "low" });
    expect(moved.pendingProviderHandoff).toBeUndefined();
    expect(moved.messages.map((m) => m.provider)).toEqual([undefined, "claude", undefined, "codex"]);

    const handoff = (await prompts()).at(-1)!.prompt!;
    for (const part of [
      "[Session goal & plan]",
      "Goal: Ship webhook retry guard",
      "Plan checklist (1/2 completed):",
      "read my notes",
      "claude answer",
      "cat notes.txt",
      "PINEAPPLE",
      "and now?",
    ]) {
      expect(handoff).toContain(part);
    }
    expect(handoff).not.toContain(SECRET);

    await turn(sessionId, { prompt: "third" });
    expect((await prompts()).at(-1)!.prompt).toBe("third");
  });

  it("says who wrote older replies that did not name a provider", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await turn(sessionId, {});
    // The state peekSession returns is the runtime's own.
    delete runtime.peekSession(sessionId)!.messages[1]!.provider;
    const moved = await turn(sessionId, { provider: "codex" });
    expect(moved.messages[1]!.provider).toBe("claude");
  });

  it("hands over again after a first turn that failed, also after a restart", async () => {
    const { runtime, start, turn, prompts, control, dir } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await turn(sessionId, { prompt: "read my notes" });
    await control("codex-fails");
    const failed = await turn(sessionId, { prompt: "second", provider: "codex", mode: "edits" });
    expect(failed).toMatchObject({ status: "error", provider: "codex", pendingProviderHandoff: true });

    await rm(join(dir, "codex-fails"));
    await runtime.dispose();
    const again = await start();
    const done = await turn(sessionId, { prompt: "third" }, again);
    expect(done.pendingProviderHandoff).toBeUndefined();
    const prompt = (await prompts()).at(-1)!.prompt!;
    expect(prompt).toContain("read my notes");
    expect(prompt).toContain("second");
    expect(prompt).toContain("third");
  });

  it("switches once when the same message arrives twice", async () => {
    const { runtime, turn, prompts } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await turn(sessionId, { prompt: "first" });
    const request = { prompt: "second", provider: "codex" as const, clientRequestId: "same-message-0123456789" };
    await turn(sessionId, request);
    const state = await turn(sessionId, request);
    expect(state.messages).toHaveLength(4);
    expect(await prompts()).toHaveLength(2);
  });

  it("starts plainly when the chat has no messages yet", async () => {
    const { runtime, turn, prompts } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await turn(sessionId, { prompt: "hello", provider: "codex" });
    expect((await prompts()).map((p) => p.prompt)).toEqual(["hello"]);
  });

  it("does not switch while a reply is running", async () => {
    const { runtime } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "first" }));
    await expect(
      runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "x", provider: "codex" })),
    ).rejects.toThrow("already running");
    expect(runtime.peekSession(sessionId)!.provider).toBe("claude");
    await runtime.waitForIdle(sessionId);
  });

  it("gets no more access than the chat has, unless it was picked for the chat as it is", async () => {
    const { runtime, turn } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode: "plan" });
    expect((await turn(sessionId, { provider: "codex" })).mode).toBe("plan");
    // Naming the provider the chat already has is not a switch, so the usual limit holds.
    await expect(turn(sessionId, { provider: "codex", mode: "full" })).rejects.toThrow("This chat is in plan mode");
    await expect(turn(sessionId, { provider: "claude", mode: "auto" })).rejects.toThrow("This chat is in plan mode");
    const seen = { provider: "codex", mode: "plan" } as const;
    expect((await turn(sessionId, { provider: "claude", mode: "ask", seen })).mode).toBe("ask");
  });

  it("refuses a message written for the chat as it was before another device changed it", async () => {
    const { runtime, turn, prompts } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode: "auto" });
    const changed = "changed on another device";
    // Codex's `auto` keeps to its sandbox; the same word for Claude Code bypasses every question.
    await expect(turn(sessionId, { mode: "auto", seen: { provider: "codex", mode: "auto" } })).rejects.toThrow(changed);
    await runtime.updateSettings(sessionId, { mode: "plan" });
    const stale = { provider: "codex", mode: "edits", seen: { provider: "claude", mode: "auto" } } as const;
    await expect(turn(sessionId, stale)).rejects.toThrow(changed);
    expect(runtime.peekSession(sessionId)).toMatchObject({ provider: "claude", mode: "plan" });
    expect(await prompts()).toEqual([]);
  });

  it("stops a Codex turn whose thread reports another approval policy", async () => {
    const { runtime, turn, prompts, control } = await setup();
    await control("codex-policy", "never");
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "codex" });
    expect((await turn(sessionId, {})).error).toContain("did not use the permission");
    expect(await prompts()).toEqual([]);
  });
});

describe("permissions of each CLI", () => {
  it.each([
    ["ask", "manual"],
    ["edits", "acceptEdits"],
    ["plan", "plan"],
    ["review", "auto"],
    ["auto", "bypassPermissions"],
  ] as const)("starts Claude Code for %s in its %s mode", async (mode, flag) => {
    const { runtime, turn, prompts } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode });
    expect((await turn(sessionId, {})).status).toBe("idle");
    const args = (await prompts())[0]!.args!;
    expect(args[args.indexOf("--permission-mode") + 1]).toBe(flag);
    // Only bypass runs without a way to ask, and only it reads the project's own settings.
    expect(args.includes("--permission-prompt-tool")).toBe(mode !== "auto");
    expect(args.includes("--setting-sources")).toBe(mode !== "auto");
  });

  it("stops a Claude turn that started in another mode", async () => {
    const { runtime, turn, control } = await setup();
    await control("reported-mode", "bypassPermissions");
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode: "review" });
    const state = await turn(sessionId, {});
    expect(state.status).toBe("error");
    expect(state.error).toContain("bypassPermissions mode instead of auto");
  });

  it.each([
    ["antigravity", "ask", "default", false],
    ["antigravity", "edits", "accept-edits", false],
    ["antigravity", "review", "auto", false],
    ["antigravity", "plan", "plan", false],
    ["antigravity", "auto", "auto", true],
    ["gemini", "ask", "default", false],
    ["gemini", "edits", "autoEdit", false],
    ["gemini", "plan", "plan", false],
    ["gemini", "auto", "yolo", false],
  ] as const)("runs %s %s in its %s mode", async (provider, mode, sent, skips) => {
    const { runtime, turn, log } = await setup();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider, mode });
    expect((await turn(sessionId, {})).error ?? null).toBeNull();
    const entry = (await log()).find((e) => e.mode)!;
    expect(entry.mode).toBe(sent);
    expect(entry.args!.includes("--dangerously-skip-permissions")).toBe(skips);
  });

  it.each(["plan", "ask", "edits", "review", "auto"] as const)(
    "sends nothing when an agent refuses the %s mode",
    async (mode) => {
      const { runtime, turn, prompts, control } = await setup();
      await control("refuse-mode");
      const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "antigravity", mode });
      const state = await turn(sessionId, {});
      expect(state.status).toBe("error");
      expect(state.error).toContain("did not switch to the permission");
      expect(await prompts()).toEqual([]);
    },
  );

  it("sends nothing in a mode an agent without modes cannot have", async () => {
    const { runtime, turn, prompts, control } = await setup();
    await control("no-modes");
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "gemini", mode: "plan" });
    expect((await turn(sessionId, {})).status).toBe("error");
    expect(await prompts()).toEqual([]);
    const asking = await runtime.createSession({ workspaceId: "ws-1", provider: "gemini", mode: "ask" });
    expect((await turn(asking.sessionId, {})).status).toBe("idle");
  });
});

describe("independent handoffs", () => {
  async function prepare(provider: "claude" | "codex" = "claude", mode?: "auto" | "full", supportsAutoMode?: boolean) {
    const { runtime, control, turn, prompts, log } = await setup();
    const source = await runtime.createSession({ workspaceId: "ws-1", provider, mode, title: "Task" });
    await turn(source.sessionId, { prompt: "original question" });
    await control("brief", "GOMSOON_BRIEF\nKeep the project and continue " + SECRET);
    const archive = vi.fn(async (id: string, revision: number) =>
      runtime.archiveSession(id, { revision, revoke: () => {} }));
    const transfer = handoffs(runtime, async () => [{
      provider: "codex", enabled: true, available: true, discoveredAt: new Date().toISOString(),
      binaryPath: null, models: [{ id: "gpt-6.3-astra", provider: "codex", label: "GPT-6.3-Astra",
        isDefault: true, supportsReasoningEffort: true, reasoningLevels: ["medium"] }],
    }, { provider: "claude", enabled: true, available: true, discoveredAt: new Date().toISOString(),
      binaryPath: null, models: [{ id: "sonnet", provider: "claude", label: "Sonnet", supportsAutoMode,
        isDefault: true, supportsReasoningEffort: false, reasoningLevels: [] }] }], () => false, archive);
    return { runtime, control, source, prompts, log, archive, transfer };
  }

  it.each(["/handoff", "/review-takeover"])("preserves unrestricted access in %s to Codex", async command => {
    const { runtime, source, control, transfer, log } = await prepare("claude", "auto");
    await control("ready", "GOMSOON_READY");
    await transfer(source.sessionId, { prompt: command + " astra 6.3" });
    await vi.waitFor(() => expect(runtime.isArchived(source.sessionId)).toBe(true), { timeout: 8000 });
    const [target] = runtime.listSessions();
    await runtime.waitForIdle(target!.sessionId);
    expect(target).toMatchObject({ provider: "codex", mode: "full" });
    const threads = (await log()).filter(entry => entry.method?.startsWith("thread/"));
    expect(threads).toHaveLength(2);
    for (const thread of threads) {
      expect(thread).toMatchObject({ params: {
        sandbox: "danger-full-access",
        approvalPolicy: { granular: { sandbox_approval: false, mcp_elicitations: true } },
      } });
    }
  }, 12000);

  it.each([
    ["full", "auto", false],
    ["auto", "review", true],
    ["auto", "ask", false],
  ] as const)(
    "translates Codex %s to Claude %s when Auto support is %s", async (mode, expected, supportsAutoMode) => {
      const { runtime, source, control, transfer } = await prepare("codex", mode, supportsAutoMode);
      await control("ready", "GOMSOON_BRIEF\nContinue the task");
      await control("claude-final", "GOMSOON_READY");
      await transfer(source.sessionId, { prompt: "/handoff sonnet" });
      await vi.waitFor(() => expect(runtime.isArchived(source.sessionId)).toBe(true), { timeout: 8000 });
      const [target] = runtime.listSessions();
      await runtime.waitForIdle(target!.sessionId);
      expect(target).toMatchObject({ provider: "claude", mode: expected });
    }, 12000);

  it.each(["/handoff", "$review-takeover"])("transfers %s after a saved acknowledgement", async command => {
    const { runtime, source, control, transfer, prompts } = await prepare();
    await control("ready", "GOMSOON_READY");
    await transfer(source.sessionId, { prompt: command + " gpt astra 6.3 medium check tests" });
    await vi.waitFor(() => expect(runtime.isArchived(source.sessionId)).toBe(true), { timeout: 8000 });
    const [target] = runtime.listSessions();
    expect(target).toMatchObject({ title: "Task - 2", cwd: source.cwd, workspaceId: source.workspaceId,
      provider: "codex", model: "gpt-6.3-astra", reasoningEffort: "medium" });
    expect(target!.parentSessionId).toBeUndefined();
    await runtime.waitForIdle(target!.sessionId);
    const received = (await prompts()).filter(entry => entry.provider === "codex");
    expect(received).toHaveLength(2);
    expect(received[0]!.prompt).toContain("Keep the project");
    expect(received[0]!.prompt).not.toContain(SECRET);
    expect(received[0]!.prompt!.includes("original question")).toBe(command.includes("review"));
    expect(received[1]!.prompt).toContain("check tests");
  }, 12000);

  it.each(["claude", "codex"])("uses the %s final reply after progress during review", async provider => {
    const { runtime, source, transfer, control, archive } = await prepare();
    await control(provider + "-final", "GOMSOON_READY");
    await transfer(source.sessionId, { prompt: "/review-takeover" + (provider === "codex" ? " astra 6.3" : "") });
    await vi.waitFor(() => expect(runtime.isArchived(source.sessionId) ||
      runtime.peekSession(source.sessionId)?.messages.at(-1)?.text.includes("Handoff incomplete")).toBe(true),
      { timeout: 8000 });
    expect(archive).toHaveBeenCalledTimes(1);
    const [target] = runtime.listSessions();
    await runtime.waitForIdle(target!.sessionId);
    expect(runtime.peekSession(target!.sessionId)?.messages[1]?.text).toMatch(/.+[\s\S]*GOMSOON_READY$/);
  }, 12000);

  it("keeps the source when the final reply only quotes the marker", async () => {
    const { runtime, source, transfer, control, archive } = await prepare();
    await control("claude-final", "Cannot reply GOMSOON_READY");
    await transfer(source.sessionId, { prompt: "/review-takeover" });
    await vi.waitFor(() => expect(runtime.peekSession(source.sessionId)?.messages.at(-1)?.text)
      .toContain("Handoff incomplete"), { timeout: 8000 });
    expect(archive).not.toHaveBeenCalled();
  }, 12000);

  it("keeps the original on a failed readiness check", async () => {
    const { runtime, source, transfer, archive } = await prepare();
    await transfer(source.sessionId, { prompt: "/handoff gpt-6.3-astra medium" });
    await vi.waitFor(() => expect(runtime.peekSession(source.sessionId)?.messages.at(-1)?.text)
      .toContain("Handoff incomplete"), { timeout: 6000 });
    expect(archive).not.toHaveBeenCalled();
    expect(runtime.isArchived(source.sessionId)).toBe(false);
  }, 10000);

  it.each(["source", "receiver"])("continues and archives when the %s is read during readiness", async read => {
    const { runtime, source, control, transfer, prompts } = await prepare();
    await control("ready", "GOMSOON_READY");
    const send = runtime.sendTurn.bind(runtime);
    vi.spyOn(runtime, "sendTurn").mockImplementation(async (id, request, options) => {
      if (id !== source.sessionId && options?.onSavedReply) {
        const saved = options.onSavedReply;
        return send(id, request, { ...options, onSavedReply: async (reply, revision) => {
          await runtime.markResultSeen(read === "source" ? source.sessionId : id);
          await saved(reply, revision);
        } });
      }
      return send(id, request, options);
    });
    await transfer(source.sessionId, { prompt: "/handoff astra 6.3 medium" });
    await vi.waitFor(() => expect(runtime.isArchived(source.sessionId) ||
      runtime.peekSession(source.sessionId)?.messages.at(-1)?.text.includes("Handoff incomplete")).toBe(true),
      { timeout: 8000 });
    expect(runtime.isArchived(source.sessionId)).toBe(true);
    const [target] = runtime.listSessions();
    await runtime.waitForIdle(target!.sessionId);
    expect((await prompts()).filter(entry => entry.provider === "codex")).toHaveLength(2);
  }, 12000);

  it("does not archive a source changed while the receiver checks readiness", async () => {
    const { runtime, source, control, transfer, archive } = await prepare();
    await control("ready", "GOMSOON_READY");
    const send = runtime.sendTurn.bind(runtime);
    vi.spyOn(runtime, "sendTurn").mockImplementation(async (id, request, options) => {
      if (id !== source.sessionId) {
        await runtime.addPluginNote(source.sessionId, { id: "test", name: "Test" }, { text: "New information" });
      }
      return send(id, request, options);
    });
    await transfer(source.sessionId, { prompt: "/handoff astra 6.3 medium" });
    await vi.waitFor(() => expect(runtime.peekSession(source.sessionId)?.messages.at(-1)?.text)
      .toContain("Handoff incomplete"), { timeout: 8000 });
    expect(archive).not.toHaveBeenCalled();
  }, 12000);

  it("leaves ordinary prose alone and rejects invalid destinations before sending", async () => {
    const { source, transfer, prompts } = await prepare();
    expect(handoffCommand.test("explain /handoff")).toBe(false);
    expect(handoffCommand.test("/handoff-extra")).toBe(false);
    await expect(transfer(source.sessionId, { prompt: "/handoff gpt-9.0 max" })).rejects.toThrow("Unknown model");
    await expect(transfer(source.sessionId, { prompt: "/handoff astra 6.3 high" })).rejects.toThrow("Unsupported effort");
    expect(await prompts()).toHaveLength(1);
  });

  it("transfers an idle child chat created by another agent into an independent chat", async () => {
    const { runtime, control, turn } = await setup();
    const parent = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", title: "Briefing" });
    const child = await runtime.createSession(
      { workspaceId: "ws-1", provider: "claude", title: "Follow-up" },
      { parentSessionId: parent.sessionId },
    );
    await turn(child.sessionId, { prompt: "original child question" });
    await control("brief", "GOMSOON_BRIEF\nKeep the follow-up work.");
    await control("claude-final", "GOMSOON_READY");
    const archive = vi.fn(async (id: string, revision: number) =>
      runtime.archiveSession(id, { revision, revoke: () => {} }));
    const transfer = handoffs(runtime, async () => [{
      provider: "claude", enabled: true, available: true, discoveredAt: new Date().toISOString(),
      binaryPath: null, models: [],
    }], () => null, archive);

    await transfer(child.sessionId, { prompt: "/review-takeover" });
    await vi.waitFor(() => expect(runtime.isArchived(child.sessionId)).toBe(true), { timeout: 8000 });
    const target = runtime.listSessions().find(s => s.title === "Follow-up - 2");
    expect(target).toBeDefined();
    expect(target!.parentSessionId).toBeUndefined();
    expect(target!.cwd).toBe(child.cwd);
    await runtime.waitForIdle(target!.sessionId);
  }, 12000);

  it("reports specific reasons when handoff is rejected", async () => {
    const { runtime, source } = await prepare();
    const archive = vi.fn(async (id: string, revision: number) =>
      runtime.archiveSession(id, { revision, revoke: () => {} }));
    const catalogs = async () => [{
      provider: "claude", enabled: true, available: true, discoveredAt: new Date().toISOString(),
      binaryPath: null, models: [],
    }];

    const watchedTransfer = handoffs(runtime, catalogs,
      () => "Another chat is still waiting for this chat to finish.", archive);
    await expect(watchedTransfer(source.sessionId, { prompt: "/review-takeover" }))
      .rejects.toThrow("Another chat is still waiting for this chat to finish.");

    const openTransfer = handoffs(runtime, catalogs, () => null, archive);
    await runtime.archiveSession(source.sessionId);
    await expect(openTransfer(source.sessionId, { prompt: "/review-takeover" }))
      .rejects.toThrow("Cannot hand off an archived chat.");
  });
});

it("reserves the saved reply for handoff even if the provider requests self archive", async () => {
  const archiveAfterReply = vi.fn(async () => {});
  const { runtime } = await setup({ open: () => ({
    url: "http://127.0.0.1:1", token: "test", readTools: [], close() {}, archiveAfterReply,
  }) });
  const source = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
  const onSavedReply = vi.fn(async () => {});
  await runtime.sendTurn(source.sessionId, { prompt: "transfer" }, { onSavedReply });
  await vi.waitFor(() => expect(onSavedReply).toHaveBeenCalled(), { timeout: 8000 });
  expect(archiveAfterReply).not.toHaveBeenCalled();
});

it("sets Claude speed per launch and rejects a tier the account does not offer", async () => {
  const { runtime, turn, prompts } = await setup();
  const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", model: "opus" });
  await turn(sessionId, { speed: "fast" });
  await turn(sessionId, { speed: null });
  expect((await turn(sessionId, { speed: "unknown" })).status).toBe("error");
  expect((await prompts()).map(({ args }) => args?.[(args.indexOf("--settings") + 1)]))
    .toEqual(['{"fastMode":true}', '{"fastMode":false}']);
});
