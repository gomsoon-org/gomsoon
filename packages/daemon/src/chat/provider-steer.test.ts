import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, SendTurnRequestSchema } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "./chat-runtime.js";

type Steer = (prompt: string) => Promise<"accepted" | "unsupported" | "unknown">;
type Provider = "claude" | "codex" | "antigravity";

const codexHome = process.env["CODEX_HOME"];
const dirs: string[] = [];
const runtimes: ChatRuntimeManager[] = [];

afterEach(async () => {
  if (codexHome === undefined) delete process.env["CODEX_HOME"];
  else process.env["CODEX_HOME"] = codexHome;
  while (runtimes.length) await runtimes.pop()!.dispose();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

const head = (log: string) => `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = (entry) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
const say = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const lines = readline.createInterface({ input: process.stdin });
`;

/** The steered text picks how the fake answers it. */
const fakeClaude = (log: string) => `${head(log)}
const text = (value) => say({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: value } } });
const result = (uuids = [], extra = {}) => say({ type: "result", session_id: "claude-1", user_message_uuids: uuids, ...extra });
const replay = (msg) => say({ type: "user", uuid: msg.uuid, isReplay: true, message: msg.message });
log({ argv: process.argv.slice(2) });
let first;
lines.on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg);
  if (msg.request?.subtype === "get_context_usage") {
    return say({ type: "control_response", response: { subtype: "success", request_id: msg.request_id,
      response: { model: "opus", rawMaxTokens: 400000, totalTokens: 120100, isAutoCompactEnabled: true, autocompactSource: "auto" } } });
  }
  if (msg.type !== "user") return;
  if (!first) {
    first = msg;
    say({ type: "system", subtype: "init", session_id: "claude-1", permissionMode: "bypassPermissions",
      model: "opus", claude_code_version: "2.1.354", slash_commands: ["compact"] });
    replay({ message: msg.message });
    if (JSON.stringify(msg.message).includes("new chat")) return result();
    text("Working.");
    return;
  }
  const steered = msg.message.content[0].text;
  if (steered === "use tool") {
    replay(msg);
    say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", id: "t" }] } });
  } else if (steered === "same turn") {
    replay(msg);
    text("Heard.");
    result([msg.uuid], { modelUsage: { opus: { contextWindow: 1000000 } } });
  } else if (steered === "listed only") {
    result([msg.uuid]);
  } else if (steered === "next turn") {
    result();
    setTimeout(() => { replay(msg); text("Follow-up."); result([msg.uuid]); }, 100);
  } else if (steered === "never read") {
    result();
  } else if (steered === "failed turn") {
    result([], { is_error: true, result: "boom" });
  } else if (steered === "crash") {
    process.exit(1);
  }
});
lines.on("close", () => process.exit(0));
`;

const fakeCodex = (log: string) => `${head(log)}
const done = () => say({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
const delta = (value) => say({ method: "item/agentMessage/delta", params: { delta: value } });
lines.on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "initialize") return say({ id: msg.id, result: {} });
  if (msg.method === "thread/start") {
    return say({ id: msg.id, result: { thread: { id: "thread-1" }, model: "m", sandbox: null } });
  }
  if (msg.method === "turn/start") {
    say({ id: msg.id, result: { turn: { id: "turn-1" } } });
    say({ method: "item/started", params: { item: { type: "agentMessage", id: "a" } } });
    return delta("Working.");
  }
  if (msg.method === "turn/interrupt") return done();
  if (msg.method !== "turn/steer") return;
  const steered = msg.params.input[0].text;
  const refuse = (code) => say({ id: msg.id, error: { code, message: "no" } });
  if (steered === "review completed" || steered === "review failed" || steered === "old turn") {
    const threadId = steered === "old turn" ? "thread-1" : "reviewer";
    const turnId = steered === "old turn" ? "previous" : "review";
    const status = steered === "review failed" ? "failed" : "completed";
    say({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution", id: "cmd" } } });
    say({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: "Reviewer only" } });
    say({ method: "turn/completed", params: { threadId, turn: { id: turnId, status } } });
    say({ id: msg.id, result: { turnId: "turn-1" } });
  } else if (steered === "mid block") {
    delta(" Still working.");
    say({ method: "item/completed", params: { item: { type: "agentMessage", id: "a" } } });
    say({ id: msg.id, result: { turnId: "turn-1" } });
    say({ method: "item/started", params: { item: { type: "userMessage", id: "u2" } } });
    delta("Heard.");
    done();
  } else if (steered === "accept") {
    say({ id: msg.id, result: { turnId: "turn-1" } });
    say({ method: "item/started", params: { item: { type: "userMessage", id: "u2" } } });
    delta("Heard.");
    done();
  } else if (steered === "no method") refuse(-32601);
  else if (steered === "wrong turn") refuse(-32600);
  else if (steered === "server fault") refuse(-32603);
  else if (steered === "answer after end") {
    done();
    setTimeout(() => say({ id: msg.id, result: { turnId: "turn-1" } }), 100);
  } else if (steered === "crash") process.exit(1);
  else if (steered === "finish") {
    say({ id: msg.id, result: { turnId: "turn-1" } });
    done();
  }
});
lines.on("close", () => process.exit(0));
`;

const fakeAgy = (log: string) => `${head(log)}
let prompt;
lines.on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg);
  const reply = (result) => say({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: {} });
  if (msg.method === "session/new") return reply({ sessionId: "agy-1" });
  if (msg.method === "session/prompt") {
    if (prompt) {
      say({jsonrpc:"2.0",id:prompt,result:{stopReason:"end_turn"}});
      return setTimeout(() => reply({stopReason:"end_turn"}), 180);
    }
    prompt = msg.id;
    say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working." } } } });
  }
  if (msg.method === "session/cancel") say({ jsonrpc: "2.0", id: prompt, result: { stopReason: "cancelled" } });
});
lines.on("close", () => process.exit(0));
`;

const FAKES = { claude: fakeClaude, codex: fakeCodex, antigravity: fakeAgy };

/** Starts a turn that stays running until the fake is told otherwise. */
async function running(provider: Provider, command?: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-steer-"));
  dirs.push(dir);
  const log = join(dir, "requests.ndjson");
  const cli = join(dir, "fake-cli.mjs");
  await writeFile(cli, FAKES[provider](log), "utf8");
  await chmod(cli, 0o755);
  process.env["CODEX_HOME"] = dir;
  const runtime = await ChatRuntimeManager.create({
    homeDir: join(dir, "home"),
    getConfig: () =>
      DaemonConfigSchema.parse({
        providers: { [provider]: { command: command ? [cli, ...command] : cli } },
      }),
    resolveWorkspace: (id) => ({
      id,
      name: "repo",
      cwd: dir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  });
  runtimes.push(runtime);
  const { sessionId } = await runtime.createSession({
    workspaceId: "ws-1",
    provider,
    mode: provider === "claude" ? "full" : "auto",
  });
  await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));
  const turns = (runtime as unknown as { activeTurns: Map<string, { steer?: Steer }> }).activeTurns;
  const run = turns.get(sessionId)!;
  const session = () => runtime.peekSession(sessionId)!;
  const reply = () => session().messages.at(-1)!.text;
  await vi.waitFor(() => expect(reply()).toContain("Working."), { timeout: 5000 });
  const logged = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const idle = () => runtime.waitForIdle(sessionId);
  return { runtime, sessionId, run, session, reply, logged, idle };
}

describe("steering a running Claude turn", () => {
  it("reads usage before closing input and changes only the next launch", async () => {
    const t = await running("claude");
    await t.run.steer!("use tool");
    await vi.waitFor(() => expect(t.session().contextUsage?.used).toBe(120100));
    expect(t.session().status).toBe("running");
    await t.run.steer!("same turn");
    await t.idle();
    const usage = t.session().contextUsage!;
    expect(usage).toMatchObject({ used: 120100, window: 400000, compact: true });
    expect(usage.choices).toContain(1000000);
    await t.runtime.updateSettings(t.sessionId, { contextChange: { id: usage.id, value: 500000 } });
    const next = await t.runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode: "full" });
    await t.runtime.sendTurn(next.sessionId, SendTurnRequestSchema.parse({ prompt: "new chat" }));
    await t.runtime.waitForIdle(next.sessionId);
    expect(t.runtime.peekSession(next.sessionId)?.contextUsage?.choices).toContain(1000000);
    await vi.waitFor(async () => {
      const launches = (await t.logged()).filter(m => m.argv);
      expect(launches[0].argv).not.toContain("--autocompact");
      expect(launches[1]?.argv).toEqual(expect.arrayContaining(["--autocompact", "500000"]));
    });
  });
  it("sends the text on stdin and reports it accepted once Claude echoes it", async () => {
    const t = await running("claude");
    const steer = t.run.steer!;
    await expect(steer("same turn")).resolves.toBe("accepted");
    await t.idle();

    expect(t.reply()).toBe("Working.\n\nHeard.");
    expect(t.session().status).toBe("idle");
    expect(t.run.steer).toBeUndefined();
    await expect(steer("late")).resolves.toBe("unsupported");

    const [start, , sent] = await t.logged();
    expect(start.argv).toContain("--replay-user-messages");
    expect(sent).toMatchObject({
      type: "user",
      priority: "next",
      uuid: expect.any(String),
      message: { role: "user", content: [{ type: "text", text: "same turn" }] },
    });
    expect((await t.logged()).filter((m) => m.type === "user")).toHaveLength(2);
  });

  it("takes the result's list of read messages as the confirmation too", async () => {
    const t = await running("claude");
    await expect(t.run.steer!("listed only")).resolves.toBe("accepted");
    await t.idle();
  });

  it("keeps the turn open when Claude reads the message in a turn of its own", async () => {
    const t = await running("claude");
    await expect(t.run.steer!("next turn")).resolves.toBe("accepted");
    await t.idle();
    expect(t.reply()).toBe("Working.\n\nFollow-up.");
    expect(t.session().status).toBe("idle");
  });

  it("ends the turn and reports unknown when the message is never read", { timeout: 20_000 }, async () => {
    const t = await running("claude");
    await expect(t.run.steer!("never read")).resolves.toBe("unknown");
    await t.idle();
    expect(t.session().status).toBe("idle");
  });

  it.each(["failed turn", "crash"])("reports unknown after a %s", async (how) => {
    const t = await running("claude");
    await expect(t.run.steer!(how)).resolves.toBe("unknown");
    await t.idle();
    expect(t.session().status).toBe("error");
    expect(t.run.steer).toBeUndefined();
  });

  it("reports unknown for a message in flight when the turn is stopped", async () => {
    const t = await running("claude");
    const steer = t.run.steer!;
    const sent = steer("no answer");
    await t.runtime.cancelTurn(t.sessionId, "user_cancel");
    await expect(sent).resolves.toBe("unknown");
    await expect(steer("after stop")).resolves.toBe("unsupported");
    await t.idle();
  });
});

describe("steering a running Codex turn", () => {
  it.each(["review completed", "review failed", "old turn"])(
    "keeps the parent running and its transcript separate after %s",
    async (event) => {
      const t = await running("codex");
      await vi.waitFor(() => expect(t.run.steer).toBeDefined());
      const steer = t.run.steer!;
      await expect(steer(event)).resolves.toBe("accepted");
      expect(t.reply()).toBe("Working.");
      expect(t.session().messages.at(-1)?.toolCalls).toEqual([]);
      await expect(steer("accept")).resolves.toBe("accepted");
      await t.idle();
      expect(t.reply()).toBe("Working.\n\nHeard.");
      expect(t.session().status).toBe("idle");
    },
  );

  it("sends turn/steer for the running turn", async () => {
    const t = await running("codex");
    await vi.waitFor(() => expect(t.run.steer).toBeDefined());
    await expect(t.run.steer!("accept")).resolves.toBe("accepted");
    await t.idle();

    expect(t.reply()).toBe("Working.\n\nHeard.");
    expect(t.run.steer).toBeUndefined();
    expect((await t.logged()).find((m) => m.method === "turn/steer").params).toEqual({
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "accept" }],
    });
  });

  it.each([
    ["no method", "unsupported"],
    ["wrong turn", "unsupported"],
    ["server fault", "unknown"],
  ])("answers %s with %s and keeps the turn going", async (how, outcome) => {
    const t = await running("codex");
    await vi.waitFor(() => expect(t.run.steer).toBeDefined());
    await expect(t.run.steer!(how)).resolves.toBe(outcome);
    await expect(t.run.steer!("finish")).resolves.toBe("accepted");
    await t.idle();
    expect(t.session().status).toBe("idle");
  });

  it("waits for an answer that comes just after the turn ends", async () => {
    const t = await running("codex");
    await vi.waitFor(() => expect(t.run.steer).toBeDefined());
    await expect(t.run.steer!("answer after end")).resolves.toBe("accepted");
    await t.idle();
  });

  it("reports unknown when Codex exits before answering, without sending again", async () => {
    const t = await running("codex");
    await vi.waitFor(() => expect(t.run.steer).toBeDefined());
    const steer = t.run.steer!;
    await expect(steer("crash")).resolves.toBe("unknown");
    await t.idle();
    await expect(steer("late")).resolves.toBe("unsupported");
    expect((await t.logged()).filter((m) => m.method === "turn/steer")).toHaveLength(1);
  });

  it("offers no steering under codex exec", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-steer-exec-"));
    dirs.push(dir);
    const cli = join(dir, "fake-exec.mjs");
    await writeFile(
      cli,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Working." } }));
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    await chmod(cli, 0o755);
    process.env["CODEX_HOME"] = dir;
    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { codex: { command: [cli, "exec"] } } }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "codex",
      mode: "auto",
    });
    await runtime.sendTurn(sessionId, SendTurnRequestSchema.parse({ prompt: "go" }));
    await vi.waitFor(() => expect(runtime.peekSession(sessionId)!.messages.at(-1)!.text).toBe("Working."), {
      timeout: 5000,
    });
    const turns = (runtime as unknown as { activeTurns: Map<string, { steer?: Steer }> }).activeTurns;
    expect(turns.get(sessionId)!.steer).toBeUndefined();
    await runtime.cancelTurn(sessionId, "user_cancel");
  });
});

describe("steering over ACP", () => {
  it("lets Antigravity yield to the next prompt without cancelling its session", async () => {
    const t = await running("antigravity");
    await t.runtime.sendTurn(t.sessionId, { prompt: "continue", behavior: "steer" });
    await t.idle();
    const log = await t.logged();
    expect(log.filter((m) => m.method === "session/prompt")).toHaveLength(2);
    expect(log.some((m) => m.method === "session/cancel")).toBe(false);
    expect(t.session().status).toBe("idle");
  });
});


it("keeps the rest of a streaming Codex block before a steer", async () => {
  const t = await running("codex");
  await t.runtime.sendTurn(t.sessionId, { prompt: "mid block", behavior: "steer" });
  await t.idle();
  expect(t.reply()).toBe("Working. Still working.\n\nHeard.");
  expect(t.session().messages.at(-2)?.steerAt?.text).toBe("Working. Still working.".length);
});
