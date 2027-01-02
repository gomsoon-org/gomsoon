import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import type { AccountManager } from "../accounts/manager.js";
import {
  buildPermissionScopeKey,
  ChatRuntimeManager,
  ChatTurnConflictError,
  type ChatRuntimeEvent,
} from "./chat-runtime.js";

const tempDirs: string[] = [];
const runtimes: ChatRuntimeManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeCli(dir: string, name: string, source: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ChatRuntimeManager", () => {
  it("tracks two independent live tool calls and forgets them after the turn", async () => {
    const dir = await makeTempDir("gomsoon-chat-activity-");
    const cli = await writeFakeCli(dir,"activity.mjs",`
import readline from "node:readline";
import {existsSync} from "node:fs";
readline.createInterface({input:process.stdin}).on("line", line => {
  if (JSON.parse(line).type !== "user") return;
  console.log(JSON.stringify({type:"assistant",message:{content:[{type:"tool_use",id:"same",name:"Bash",input:{command:"adb -s serial shell input text secret"}}]}}));
  const tick=setInterval(()=>{
    if (!existsSync("finish")) return;
    clearInterval(tick);
    console.log(JSON.stringify({type:"result",subtype:"success",is_error:false}));
    process.exit(0);
  },40);
});`);
    const runtime = await ChatRuntimeManager.create({
      homeDir:join(dir,"home"),
      getConfig:()=>DaemonConfigSchema.parse({providers:{claude:{command:cli}}}),
      resolveWorkspace:id=>({id,name:"repo",cwd:dir,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}),
    });
    runtimes.push(runtime);
    const ids = await Promise.all(["a","b"].map(async workspaceId=>{
      const {sessionId}=await runtime.createSession({workspaceId,provider:"claude"});
      await runtime.sendTurn(sessionId,{prompt:"check"});
      return sessionId;
    }));
    try {
      await vi.waitFor(()=>expect(runtime.activityGroups().map(g=>g.sessionId).sort()).toEqual([...ids].sort()),{timeout:5000});
      expect(JSON.stringify(runtime.activityGroups())).not.toMatch(/serial|secret/);
    } finally {
      await writeFile(join(dir,"finish"),"");
    }
    await Promise.all(ids.map(id=>runtime.waitForIdle(id)));
    expect(runtime.activityGroups()).toEqual([]);
  },15000);

  it("streams Claude deltas/tool calls, captures nativeId, and resumes imported sessions with --resume", async () => {
    const dir = await makeTempDir("gomsoon-chat-claude-");
    const homeDir = join(dir, "home");
    const workDir = join(dir, "repo");
    await writeFile(join(dir, "placeholder"), "", "utf8");

    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude.mjs",
      `
import readline from "node:readline";
const args = process.argv.slice(2);
const resumeIdx = args.indexOf("--resume");
const resumedId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: resumedId ?? "claude-native-99" }));
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } }));
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: resumedId ? "resumed:" + resumedId : "fresh" } } }));
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { path: "README.md" } }] } }));
    console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "file content", is_error: false }] } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
    process.exit(0);
  }
});
`,
    );

    const events: ChatRuntimeEvent[] = [];
    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: fakeClaude } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
      resolveImportedSession: (id) =>
        id === "sess-imported-1"
          ? {
              id: "sess-imported-1",
              workspaceId: "ws-1",
              provider: "claude",
              nativeId: "native-abc-123",
              cwd: dir,
              title: "Imported Claude session",
              firstPromptPreview: "Prior prompt",
              lastPromptPreview: "Prior prompt",
              updatedAt: new Date().toISOString(),
              importedAt: new Date().toISOString(),
              archivedAt: null,
              messageCount: 1,
              transcriptTruncated: false,
            }
          : null,
      loadImportedTranscript: async () => ({
        sessionId: "sess-imported-1",
        provider: "claude",
        nativeId: "native-abc-123",
        extractedAt: new Date().toISOString(),
        truncated: false,
        messages: [
          { id: "old-1", role: "user", text: "Prior prompt", toolCalls: [] },
        ],
      }),
      onEvent: (ev) => events.push(ev),
    });
    runtimes.push(runtime);

    // 1. Continue an imported session directly
    const turnInfo = await runtime.sendTurn("sess-imported-1", {
      prompt: "Continue from where we left off",
    });
    expect(turnInfo.turnId).toBeTruthy();

    await runtime.waitForIdle("sess-imported-1");
    const resumedState = await runtime.getSession("sess-imported-1");
    expect(resumedState?.nativeId).toBe("native-abc-123");
    expect(resumedState?.messages).toHaveLength(3); // old-1 + user + assistant
    expect(resumedState?.messages[2]?.text).toBe("Hello resumed:native-abc-123");
    expect(resumedState?.messages[2]?.toolCalls[0]?.name).toBe("Read");
    expect(resumedState?.messages[2]?.toolCalls[0]?.textOffset).toBe("Hello resumed:native-abc-123".length);
    expect(resumedState?.messages[2]?.toolCalls[0]?.status).toBe("done");
    expect(events.some((e) => e.type === "chat_turn_delta")).toBe(true);
    expect(workDir).toBeTruthy();
  });

  it("runs a repeated request once, also after a restart, and lets a retry start a turn that could not be saved", async () => {
    const dir = await makeTempDir("gomsoon-chat-retry-");
    const homeDir = join(dir, "home");
    const runLog = join(dir, "runs.log");
    const cli = await writeFakeCli(
      dir,
      "fake-claude-retry.mjs",
      `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return;
  appendFileSync(${JSON.stringify(runLog)}, "run\\n");
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
  process.exit(0);
});
`,
    );
    const start = async () => {
      const runtime = await ChatRuntimeManager.create({
        homeDir,
        getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } } }),
        resolveWorkspace: (id) => ({
          id,
          name: "repo",
          cwd: dir,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      });
      runtimes.push(runtime);
      return runtime;
    };
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    const request = { prompt: "Once", clientRequestId: "b".repeat(32) };

    const persist = vi
      .spyOn(runtime as unknown as { persistSession: () => Promise<void> }, "persistSession")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(runtime.sendTurn(sessionId, request)).rejects.toThrow("disk full");
    expect((await runtime.getSession(sessionId))?.messages).toEqual([]);
    persist.mockRestore();

    const [a, b] = await Promise.all([
      runtime.sendTurn(sessionId, request),
      runtime.sendTurn(sessionId, request),
    ]);
    expect(b.turnId).toBe(a.turnId);
    await runtime.waitForIdle(sessionId);
    await runtime.dispose();

    const restarted = await start();
    expect((await restarted.sendTurn(sessionId, request)).turnId).toBe(a.turnId);
    expect((await restarted.getSession(sessionId))?.messages).toHaveLength(2);
    expect(await readFile(runLog, "utf8")).toBe("run\n");
  });

  it("titles a chat from the first message even when a plugin's note came before it", async () => {
    const dir = await makeTempDir("gomsoon-chat-note-title-");
    const cli = await writeFakeCli(dir, "fake-claude-title.mjs", "process.exit(0);");
    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } } }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.addPluginNote(sessionId, { id: "mailer", name: "Mailer" }, { text: "Ready" });
    await runtime.sendTurn(sessionId, { prompt: "Sort the inbox" });
    await runtime.waitForIdle(sessionId);
    expect((await runtime.getSession(sessionId))?.title).toBe("Sort the inbox");
  });

  it("accepts the next message as soon as a turn is reported finished", async () => {
    const dir = await makeTempDir("gomsoon-chat-next-");
    const cli = await writeFakeCli(
      dir,
      "fake-claude-next.mjs",
      `
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return;
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
  process.exit(0);
});
`,
    );
    let next: Promise<unknown> | undefined;
    const runtime: ChatRuntimeManager = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } } }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      onEvent: (event) => {
        if (event.type !== "chat_turn_finished") return;
        next ??= runtime.sendTurn(event.sessionId, { prompt: "Second" });
        next.catch(() => {});
      },
    });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "First" });
    await vi.waitFor(() => expect(next).toBeDefined(), 5000);
    await next;
    await runtime.waitForIdle(sessionId);
    const prompts = (await runtime.getSession(sessionId))?.messages.filter((m) => m.role === "user");
    expect(prompts?.map((m) => m.text)).toEqual(["First", "Second"]);
  });

  it("drops a message that waits for the save when the chat is stopped", async () => {
    const dir = await makeTempDir("gomsoon-chat-stop-next-");
    const cli = await writeFakeCli(
      dir,
      "fake-claude-next.mjs",
      `
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return;
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
  process.exit(0);
});
`,
    );
    let next: Promise<unknown> | undefined;
    const runtime: ChatRuntimeManager = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } } }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      onEvent: (event) => {
        if (event.type !== "chat_turn_finished") return;
        next ??= runtime.sendTurn(event.sessionId, { prompt: "Second" });
        next.catch(() => {});
        // Let the send reach its wait before the stop arrives.
        queueMicrotask(() => void runtime.cancelTurn(event.sessionId));
      },
    });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "First" });
    await vi.waitFor(() => expect(next).toBeDefined(), 5000);
    await expect(next).rejects.toBeInstanceOf(ChatTurnConflictError);
    await runtime.waitForIdle(sessionId);
    const prompts = (await runtime.getSession(sessionId))?.messages.filter((m) => m.role === "user");
    expect(prompts?.map((m) => m.text)).toEqual(["First"]);
  });

  it("drops a waiting message when a stopped chat is stopped again", async () => {
    const dir = await makeTempDir("gomsoon-chat-stop-twice-");
    const cli = await writeFakeCli(
      dir,
      "fake-claude-next.mjs",
      `
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return;
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
  process.exit(0);
});
`,
    );
    let next: Promise<unknown> | undefined;
    const runtime: ChatRuntimeManager = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } } }),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      onEvent: (event) => {
        if (event.type !== "chat_turn_finished") return;
        void runtime.cancelTurn(event.sessionId);
        next ??= runtime.sendTurn(event.sessionId, { prompt: "Second" });
        next.catch(() => {});
        // Let the send reach its wait before the stop arrives.
        queueMicrotask(() => void runtime.cancelTurn(event.sessionId));
      },
    });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "First" });
    await vi.waitFor(() => expect(next).toBeDefined(), 5000);
    await expect(next).rejects.toBeInstanceOf(ChatTurnConflictError);
    await runtime.waitForIdle(sessionId);
    const prompts = (await runtime.getSession(sessionId))?.messages.filter((m) => m.role === "user");
    expect(prompts?.map((m) => m.text)).toEqual(["First"]);
  });

  it("keeps file paths out of the error a chat shows", async () => {
    const dir = await makeTempDir("gomsoon-chat-path-");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({}),
      resolveWorkspace: (id) => ({
        id,
        name: "repo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      accountManager: {
        getState: () => readFileSync(join(dir, "missing.json")),
      } as unknown as AccountManager,
    });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "First" });
    await runtime.waitForIdle(sessionId);
    const session = await runtime.getSession(sessionId);
    expect(session?.error).toBe("Could not read or write a file on the Mac (ENOENT)");
    expect(JSON.stringify(session?.messages)).not.toContain("missing.json");
    expect(logged.mock.calls.flat().join(" ")).toContain("missing.json");
    logged.mockRestore();
  });

  it("handles permission prompts in ask mode (allow_once, allow_session, deny) and turn cancellation", async () => {
    const dir = await makeTempDir("gomsoon-chat-perm-");
    const homeDir = join(dir, "home");

    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude-perm.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let stage = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    const text = msg.message?.content ?? "";
    if (text.includes("hang")) {
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Working..." } } }));
      // stay open waiting for interrupt
      return;
    }
    stage = 1;
    console.log(JSON.stringify({
      type: "control_request",
      request_id: "req-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } }
    }));
  } else if (msg.type === "control_response" && stage === 1) {
    const behavior = msg.response?.response?.behavior;
    stage = 2;
    if (behavior === "allow") {
      console.log(JSON.stringify({
        type: "control_request",
        request_id: "req-2",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } }
      }));
    } else {
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Denied" } } }));
      console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
      process.exit(0);
    }
  } else if (msg.type === "control_response" && stage === 2) {
    const behavior = msg.response?.response?.behavior;
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Ran both: " + behavior } } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
    process.exit(0);
  } else if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    console.log(JSON.stringify({ type: "result", subtype: "interrupted", is_error: false }));
    process.exit(0);
  }
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: fakeClaude } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const session = await runtime.createSession({
      workspaceId: "ws-1",
      provider: "claude",
      mode: "ask",
    });

    await runtime.sendTurn(session.sessionId, { prompt: "Run command", mode: "ask" });

    // Wait for first permission request
    let permId: string | undefined;
    for (let i = 0; i < 60; i += 1) {
      const st = await runtime.getSession(session.sessionId);
      if (st && st.pendingPermissions.length > 0) {
        permId = st.pendingPermissions[0]!.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(permId).toBeTruthy();

    // Approve for session — second Bash request should auto-approve without prompting!
    await runtime.respondPermission(session.sessionId, permId!, "allow_session");
    await expect(
      runtime.respondPermission(session.sessionId, permId!, "deny"),
    ).rejects.toThrow();

    await runtime.waitForIdle(session.sessionId);
    const doneState = await runtime.getSession(session.sessionId);
    expect(doneState?.messages.at(-1)?.text).toContain("Ran both: allow");

    // Now test turn cancellation
    await runtime.sendTurn(session.sessionId, { prompt: "Please hang", mode: "ask" });
    await new Promise((r) => setTimeout(r, 80));
    const cancelled = await runtime.cancelTurn(session.sessionId);
    expect(cancelled).toBe(true);
    await runtime.waitForIdle(session.sessionId);
    const afterCancel = await runtime.getSession(session.sessionId);
    expect(afterCancel?.status).toBe("idle");
  });

  it("supports Codex app-server thread/resume, approval prompts, and Gemini ACP streaming", async () => {
    const dir = await makeTempDir("gomsoon-chat-multi-");
    const homeDir = join(dir, "home");

    const fakeCodex = await writeFakeCli(
      dir,
      "fake-codex.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "fake-codex" } }));
  } else if (msg.method === "thread/resume" || msg.method === "thread/start") {
    const tid = msg.params?.threadId ?? "codex-thread-1";
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: tid } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-codex-1" } } }));
    console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "Codex reply ok" } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { turn: { id: "turn-codex-1", status: "completed" } } }));
    process.exit(0);
  }
});
`,
    );

    const fakeGemini = await writeFakeCli(
      dir,
      "fake-gemini.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "gem-sess-1" } }));
  } else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Gemini ACP ok" } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: {
            codex: { command: fakeCodex },
            gemini: { command: fakeGemini },
          },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const codexSess = await runtime.createSession({ workspaceId: "ws-1", provider: "codex" });
    await runtime.sendTurn(codexSess.sessionId, { prompt: "Hi codex" });
    await runtime.waitForIdle(codexSess.sessionId);
    const codexState = await runtime.getSession(codexSess.sessionId);
    expect(codexState?.messages.at(-1)?.text).toBe("Codex reply ok");
    expect(codexState?.nativeId).toBe("codex-thread-1");

    const gemSess = await runtime.createSession({ workspaceId: "ws-1", provider: "gemini" });
    await runtime.sendTurn(gemSess.sessionId, { prompt: "Hi gemini" });
    await runtime.waitForIdle(gemSess.sessionId);
    const gemState = await runtime.getSession(gemSess.sessionId);
    expect(gemState?.messages.at(-1)?.text).toBe("Gemini ACP ok");
    expect(gemState?.nativeId).toBe("gem-sess-1");
  });

  it("rejects concurrent sendTurn calls, never falls back to allow on Gemini deny, and handles early Codex exit safely", async () => {
    const dir = await makeTempDir("gomsoon-chat-hardening-");
    const homeDir = join(dir, "home");

    const fakeCodexCrash = await writeFakeCli(
      dir,
      "fake-codex-crash.mjs",
      `process.stderr.write("codex boot failed\\n"); process.exit(1);`,
    );

    const fakeGeminiDeny = await writeFakeCli(
      dir,
      "fake-gemini-deny.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let promptReqId = 3;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "gem-deny-1" } }));
  } else if (msg.method === "session/prompt") {
    promptReqId = msg.id;
    // Only offer allow_once (no reject option) — deny MUST return cancelled, NEVER allow_once!
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "session/request_permission",
      params: {
        toolCall: { title: "Bash", rawInput: { command: "rm -rf /tmp/x" } },
        options: [{ optionId: "opt-allow", kind: "allow_once" }]
      }
    }));
  } else if (msg.id === 99) {
    const outcome = msg.result?.outcome?.outcome;
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OUTCOME:" + outcome } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: promptReqId, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: {
            codex: { command: fakeCodexCrash },
            gemini: { command: fakeGeminiDeny },
          },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    // 1. Early Codex exit must NOT trigger unhandled rejection
    const codexSess = await runtime.createSession({ workspaceId: "ws-1", provider: "codex" });
    await runtime.sendTurn(codexSess.sessionId, { prompt: "crash early" });
    await runtime.waitForIdle(codexSess.sessionId);
    const codexState = await runtime.getSession(codexSess.sessionId);
    expect(codexState?.status).toBe("error");

    // 2. Concurrent sendTurn race rejected with conflict; Gemini deny without reject option returns cancelled
    const gemSess = await runtime.createSession({ workspaceId: "ws-1", provider: "gemini", mode: "ask" });
    const [first, second] = await Promise.allSettled([
      runtime.sendTurn(gemSess.sessionId, { prompt: "first", mode: "ask" }),
      runtime.sendTurn(gemSess.sessionId, { prompt: "second", mode: "ask" }),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");

    let permId: string | undefined;
    for (let i = 0; i < 60; i += 1) {
      const st = await runtime.getSession(gemSess.sessionId);
      if (st && st.pendingPermissions.length > 0) {
        permId = st.pendingPermissions[0]!.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(permId).toBeTruthy();
    await runtime.respondPermission(gemSess.sessionId, permId!, "deny");
    await runtime.waitForIdle(gemSess.sessionId);
    const gemDone = await runtime.getSession(gemSess.sessionId);
    expect(gemDone?.messages.at(-1)?.text).toContain("OUTCOME:cancelled");
  });

  it("cancels cleanly during Gemini ACP session/load without hanging dispose", async () => {
    const dir = await makeTempDir("gomsoon-chat-acp-cancel-");
    const homeDir = join(dir, "home");

    const fakeAcpHang = await writeFakeCli(
      dir,
      "fake-acp-hang.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-hang-1" } }));
  } else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
  // Intentionally stall on session/load to test cancel during load!
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { gemini: { command: fakeAcpHang } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const sess = await runtime.createSession({ workspaceId: "ws-1", provider: "gemini" });
    await runtime.sendTurn(sess.sessionId, { prompt: "first turn" });
    await runtime.waitForIdle(sess.sessionId);

    // Second turn enters session/load which stalls; cancel MUST settle cleanly
    await runtime.sendTurn(sess.sessionId, { prompt: "second turn" });
    await new Promise((r) => setTimeout(r, 80));
    expect(await runtime.cancelTurn(sess.sessionId)).toBe(true);
    await runtime.waitForIdle(sess.sessionId);
    const after = await runtime.getSession(sess.sessionId);
    expect(after?.status).toBe("idle");
  });

  it("hashes full permission inputs without prefix collisions, preserves tool-first markdown, merges partial ACP updates, and kills surviving descendants", async () => {
    // 1. F7 negative tests: long-prefix collision and extra-param differences must produce distinct keys
    const prefix = "a".repeat(250);
    const keyA = buildPermissionScopeKey({
      toolName: "Bash",
      cwd: "/repo",
      command: `${prefix} --safe`,
      summary: `${prefix.slice(0, 200)}`,
      rawInput: { command: `${prefix} --safe`, timeout: 5 },
    });
    const keyB = buildPermissionScopeKey({
      toolName: "Bash",
      cwd: "/repo",
      command: `${prefix} --evil`,
      summary: `${prefix.slice(0, 200)}`,
      rawInput: { command: `${prefix} --evil`, timeout: 5 },
    });
    const keyC = buildPermissionScopeKey({
      toolName: "Bash",
      cwd: "/repo",
      command: `${prefix} --safe`,
      summary: `${prefix.slice(0, 200)}`,
      rawInput: { command: `${prefix} --safe`, timeout: 999 },
    });
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyC);

    // 2. F7 (ACP allow_once only), F40 (tool-first streaming), F42 (partial tool_call_update)
    const dir = await makeTempDir("gomsoon-chat-p2-fixes-");
    const homeDir = join(dir, "home");
    const pidFile = join(dir, "descendant.pid");

    const fakeAcpRich = await writeFakeCli(
      dir,
      "fake-acp-rich.mjs",
      `
import readline from "node:readline";
let selectedOption = "none";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-rich-1" } }));
  } else if (msg.method === "session/prompt") {
    // Request permission with BOTH allow_always and allow_once to verify daemon sends allow_once even for allow_session!
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: 77,
      method: "session/request_permission",
      params: {
        toolCall: { title: "RunShell", rawInput: { command: "echo hi", cwd: "/custom/cwd" } },
        options: [
          { optionId: "opt-always", kind: "allow_always" },
          { optionId: "opt-once", kind: "allow_once" },
          { optionId: "opt-deny", kind: "reject_once" }
        ]
      }
    }));
  } else if (msg.id === 77) {
    selectedOption = msg.result?.outcome?.optionId || "none";
    // Tool-first turn followed by split heading "##" + " Summary"
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "ReadFile",
          status: "in_progress",
          rawInput: { path: "README.md" }
        }
      }
    }));
    // Partial tool_call_update omitting title and rawInput, supplying content instead of rawOutput
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ type: "text", text: "file body ok" }]
        }
      }
    }));
    // Second partial update without status must NOT reset completed back to running
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1"
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "##" } } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: " Summary (" + selectedOption + ")" } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
});
`,
    );

    // 3. F12: leader spawns background descendant that ignores SIGTERM and leader exits immediately
    const fakeClaudeDescendant = await writeFakeCli(
      dir,
      "fake-claude-desc.mjs",
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], {
  stdio: "ignore"
});
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  console.log(JSON.stringify({ type: "result", result: "done" }));
  process.exit(0);
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: {
            gemini: { command: fakeAcpRich },
            claude: { command: fakeClaudeDescendant },
          },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    // Run ACP rich test
    const acpSess = await runtime.createSession({ workspaceId: "ws-1", provider: "gemini", mode: "ask" });
    await runtime.sendTurn(acpSess.sessionId, { prompt: "check acp", mode: "ask" });
    let perm: { id: string; cwd?: string } | undefined;
    for (let i = 0; i < 60; i += 1) {
      const st = await runtime.getSession(acpSess.sessionId);
      if (st && st.pendingPermissions.length > 0) {
        perm = st.pendingPermissions[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(perm?.cwd).toBe("/custom/cwd");
    await runtime.respondPermission(acpSess.sessionId, perm!.id, "allow_session");
    await runtime.waitForIdle(acpSess.sessionId);
    const acpDone = await runtime.getSession(acpSess.sessionId);
    const assistant = acpDone?.messages.at(-1);
    expect(assistant?.text).toBe("## Summary (opt-once)");
    expect(assistant?.toolCalls).toHaveLength(1);
    expect(assistant?.toolCalls[0]).toMatchObject({
      id: "tc-1",
      name: "ReadFile",
      status: "done",
      summary: "README.md",
      output: "file body ok",
    });

    // Run F12 surviving descendant test
    const claudeSess = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(claudeSess.sessionId, { prompt: "spawn descendant" });
    await runtime.waitForIdle(claudeSess.sessionId);
    const descPid = Number((await readFile(pidFile, "utf8")).trim());
    expect(descPid).toBeGreaterThan(0);
    // Descendant MUST be dead after turn teardown even though leader exited first and descendant ignored SIGTERM
    expect(() => process.kill(descPid, 0)).toThrow();
  });

  it("cleans legacy Antigravity USER_REQUEST wrappers on load for persisted imported chats without touching non-imported chats", async () => {
    const dir = await makeTempDir("gomsoon-ag-load-");
    const homeDir = join(dir, "home");
    const sessionsDir = join(homeDir, "chat-sessions");
    await mkdir(sessionsDir, { recursive: true });

    const wrappedPrompt = [
      "<USER_REQUEST>",
      "Reply with the single word: ok",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-25T12:00:00+11:00.",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "Model changed.",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");
    const plainWithTags = "Please explain <USER_REQUEST> and <ADDITIONAL_METADATA>";
    const now = "2026-12-25T12:00:00.000Z";

    // Previously imported and continued Antigravity chat
    await writeFile(
      join(sessionsDir, "sess-ag-imported.json"),
      JSON.stringify({
        sessionId: "sess-ag-imported",
        workspaceId: "ws-1",
        provider: "antigravity",
        nativeId: "ag-native-1",
        title: "Imported AG",
        cwd: dir,
        mode: "auto",
        status: "idle",
        revision: 2,
        activeTurnId: null,
        pendingPermissions: [],
        importedAt: now,
        transcriptTruncated: false,
        error: null,
        updatedAt: now,
        messages: [
          { id: "m1", role: "user", text: wrappedPrompt, timestamp: now, streaming: false, toolCalls: [] },
          { id: "m2", role: "assistant", text: "ok", timestamp: now, streaming: false, toolCalls: [] },
          { id: "m3", role: "user", text: plainWithTags, timestamp: now, streaming: false, toolCalls: [] },
        ],
      }),
      "utf8",
    );

    // Non-imported Antigravity chat created directly in Gomsoon
    await writeFile(
      join(sessionsDir, "chat-ag-native.json"),
      JSON.stringify({
        sessionId: "chat-ag-native",
        workspaceId: "ws-1",
        provider: "antigravity",
        nativeId: "ag-native-2",
        title: "Fresh AG",
        cwd: dir,
        mode: "auto",
        status: "idle",
        revision: 1,
        activeTurnId: null,
        pendingPermissions: [],
        transcriptTruncated: false,
        error: null,
        updatedAt: now,
        messages: [
          { id: "n1", role: "user", text: wrappedPrompt, timestamp: now, streaming: false, toolCalls: [] },
        ],
      }),
      "utf8",
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () => DaemonConfigSchema.parse({}),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: now, updatedAt: now }
          : null,
    });
    runtimes.push(runtime);

    const importedState = await runtime.getSession("sess-ag-imported");
    expect(importedState?.messages.map((m) => m.text)).toEqual([
      "Reply with the single word: ok",
      "ok",
      plainWithTags,
    ]);

    const freshState = await runtime.getSession("chat-ag-native");
    expect(freshState?.messages[0]?.text).toBe(wrappedPrompt);
  });
});

describe("automatic chat titles", () => {
  async function fixture() {
    const dir = await makeTempDir("gomsoon-naming-");
    const command = await writeFakeCli(dir, "fake.mjs", `
      console.log(JSON.stringify({type: "ai-title", aiTitle: "Native task"}));
      console.log(JSON.stringify({type: "result", subtype: "success", is_error: false}));
    `);
    return {
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command } } }),
      resolveWorkspace: (id: string) => ({
        id, name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }),
    };
  }

  it("defers a command-only turn until the first task and cancels late titles on archive", async () => {
    const config = await fixture();
    let complete!: (value: { title: string }) => void;
    const pending = new Promise<{ title: string }>((resolve) => { complete = resolve; });
    const generateNames = vi.fn((_provider: string, _launch: unknown, _prompt: string, _signal: AbortSignal) => pending);
    const runtime = await ChatRuntimeManager.create({ ...config, generateNames });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "/interview-me /grill-me" });
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)?.title).toBe("New chat");
    expect(generateNames).not.toHaveBeenCalled();
    await runtime.sendTurn(sessionId, { prompt: "Fix login" });
    await runtime.waitForIdle(sessionId);
    expect(generateNames).toHaveBeenCalledOnce();
    await runtime.archiveSession(sessionId);
    expect(generateNames.mock.calls[0]![3].aborted).toBe(true);
    await runtime.unarchiveSession(sessionId);
    complete({ title: "Stale" });
    await pending;
    expect(runtime.peekSession(sessionId)?.title).not.toBe("Stale");
  });

  it("protects a legacy custom title even when the first message names a branch", async () => {
    const config = await fixture();
    const runtime = await ChatRuntimeManager.create(config);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws", provider: "claude", title: "Saved" });
    await runtime.dispose();
    const file = join(config.homeDir, "chat-sessions", sessionId + ".json");
    const legacy = JSON.parse(await readFile(file, "utf8"));
    delete legacy.titleSource;
    await writeFile(file, JSON.stringify(legacy));
    const generateNames = vi.fn(async () => ({ title: "Generated", branch: "fix-login" }));
    const reopened = await ChatRuntimeManager.create({
      ...config, generateNames,
      resolveWorkspace: (id) => ({ ...config.resolveWorkspace(id), pendingBranch: "initial" }),
      prepareBranchNaming: async () => (generate) => { void generate(new AbortController().signal); },
    });
    runtimes.push(reopened);
    await reopened.sendTurn(sessionId, { prompt: "Fix login" });
    await reopened.waitForIdle(sessionId);
    expect(generateNames).toHaveBeenCalledOnce();
    expect(await reopened.setSessionTitle(sessionId, "#123 Fix login", true)).toBe(false);
    expect(reopened.peekSession(sessionId)?.title).toBe("Saved");
  });

  it("uses a provider title on failure without retrying on the next turn", async () => {
    const generateNames = vi.fn(async () => { throw new Error("unavailable"); });
    const runtime = await ChatRuntimeManager.create({ ...await fixture(), generateNames });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "/interview-me /grill-me\nFix login" });
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)?.title).toBe("Native task");
    await runtime.sendTurn(sessionId, { prompt: "continue" });
    await runtime.waitForIdle(sessionId);
    expect(generateNames).toHaveBeenCalledOnce();
  });

  it("keeps a ticket title across a late generation and restart", async () => {
    const config = await fixture();
    let resolve!: (result: { title: string }) => void;
    const pending = new Promise<{ title: string }>((done) => { resolve = done; });
    const runtime = await ChatRuntimeManager.create({ ...config, generateNames: () => pending });
    runtimes.push(runtime);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "/interview-me /grill-me\nFix login" });
    await runtime.waitForIdle(sessionId);
    await runtime.setSessionTitle(sessionId, "#42 Fix login", true);
    resolve({ title: "Too late" });
    await pending;
    await runtime.dispose();
    const reopened = await ChatRuntimeManager.create(config);
    runtimes.push(reopened);
    expect(reopened.peekSession(sessionId)).toMatchObject({ title: "#42 Fix login", titleSource: "ticket" });
  });

  it("migrates old prompt titles on disk without changing their history or order", async () => {
    const config = await fixture();
    const runtime = await ChatRuntimeManager.create(config);
    const { sessionId } = await runtime.createSession({ workspaceId: "ws", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "Fix login" });
    await runtime.waitForIdle(sessionId);
    await runtime.dispose();
    const file = join(config.homeDir, "chat-sessions", sessionId + ".json");
    const legacy = JSON.parse(await readFile(file, "utf8"));
    delete legacy.titleSource;
    legacy.title = "Fix login";
    await writeFile(file, JSON.stringify(legacy));
    const generateNames = vi.fn(async () => ({ title: "Repair login" }));
    const reopened = await ChatRuntimeManager.create({ ...config, generateNames });
    runtimes.push(reopened);
    await vi.waitFor(() => expect(reopened.peekSession(sessionId)?.title).toBe("Repair login"));
    await reopened.dispose();
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      title: "Repair login", updatedAt: legacy.updatedAt, messages: legacy.messages,
    });
    expect(generateNames).toHaveBeenCalledOnce();
  });
});

describe("Claude error result diagnostics", () => {
  it("surfaces msg.errors from Claude error_during_execution results", async () => {
    const dir = await makeTempDir("gomsoon-chat-claude-errors-");
    const homeDir = join(dir, "home");
    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude-errors.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  console.log(JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: ["No conversation found with session ID: 11111111-2222-4333-8444-555555555555"],
    startup_failure_reason: "resume_target_not_found",
  }));
  process.exit(1);
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: fakeClaude } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "resume" });
    await runtime.waitForIdle(sessionId);

    const session = runtime.peekSession(sessionId);
    expect(session?.status).toBe("error");
    expect(session?.error).toContain("No conversation found with session ID: 11111111-2222-4333-8444-555555555555");
  });

  it("falls back to stderr when Claude error result has no result, error, or errors text", async () => {
    const dir = await makeTempDir("gomsoon-chat-claude-stderr-");
    const homeDir = join(dir, "home");
    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude-stderr.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true }));
  process.stderr.write("Missing session transcript on disk\\n");
  process.exit(1);
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: fakeClaude } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "resume" });
    await runtime.waitForIdle(sessionId);

    const session = runtime.peekSession(sessionId);
    expect(session?.status).toBe("error");
    expect(session?.error).toContain("Missing session transcript on disk");
  });

  it("still fails with default message when Claude emits textless is_error result and exits 0", async () => {
    const dir = await makeTempDir("gomsoon-chat-claude-textless-");
    const homeDir = join(dir, "home");
    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude-textless.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true }));
  process.exit(0);
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: fakeClaude } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "resume" });
    await runtime.waitForIdle(sessionId);

    const session = runtime.peekSession(sessionId);
    expect(session?.status).toBe("error");
    expect(session?.error).toBe("Claude returned an error result");
  });

  it("allows Antigravity local confirmations in shared folders only for permitted local-owner turns", async () => {
    const dir = await makeTempDir("gomsoon-chat-agy-shared-");
    const homeDir = join(dir, "home");
    const fakeAgy = await writeFakeCli(
      dir,
      "fake-agy-confirm.mjs",
      `
import { connect } from "node:net";
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
const ask = () => new Promise((resolve) => {
  const s = connect(process.env.GOMSOON_CONFIRM_SOCKET);
  let buf = "";
  s.setEncoding("utf8");
  s.once("connect", () => s.write(JSON.stringify({
    sessionId: process.env.GOMSOON_SESSION_ID,
    token: process.env.GOMSOON_CONFIRM_TOKEN,
    toolName: "MCP google_helper",
    message: "Confirm shared workspace write",
    question: "Allow once?",
  }) + "\\n"));
  s.on("data", (c) => { buf += c; });
  s.once("error", () => resolve("error"));
  s.once("close", () => resolve(buf.trim() || "closed"));
});
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return out({ id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "session/new") return out({ id: msg.id, result: { sessionId: "agy-shared-1" } });
  if (msg.method === "session/prompt") {
    const text = await ask();
    out({ method: "session/update", params: { sessionId: "agy-shared-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    return out({ id: msg.id, result: {} });
  }
});
`,
    );

    let ownerAllowed = true;
    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { antigravity: { command: fakeAgy } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-shared"
          ? { id: "ws-shared", name: "shared-repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
      sharing: {
        shared: () => true,
        blocks: () => false,
        allowsOwnerChat: () => ownerAllowed,
      },
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession(
      { workspaceId: "ws-shared", provider: "antigravity" },
      { localOwner: true },
    );

    // Case 1: localOwner + allowsOwnerChat=true -> card appears and Allow succeeds
    await runtime.sendTurn(sessionId, { prompt: "go" }, { localOwner: true });
    await vi.waitFor(() => {
      const pending = runtime.peekSession(sessionId)?.pendingPermissions ?? [];
      expect(pending.length).toBe(1);
    }, { timeout: 5000 });
    const perm = runtime.peekSession(sessionId)!.pendingPermissions[0]!;
    await runtime.respondPermission(sessionId, perm.id, "allow_once", true, true);
    await runtime.waitForIdle(sessionId);
    expect(JSON.parse(runtime.peekSession(sessionId)!.messages.at(-1)!.text)).toEqual({ answer: "allow" });

    // Case 2: allowsOwnerChat=false -> denied immediately with no card
    ownerAllowed = false;
    await runtime.sendTurn(sessionId, { prompt: "go again" }, { localOwner: true });
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.pendingPermissions).toEqual([]);
    expect(JSON.parse(runtime.peekSession(sessionId)!.messages.at(-1)!.text)).toEqual({ answer: "deny" });
  }, 15000);

  it("withdraws pending Claude confirmation immediately on result even while waiting for context usage", async () => {
    const dir = await makeTempDir("gomsoon-chat-claude-ctx-abort-");
    const homeDir = join(dir, "home");
    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude-ctx.mjs",
      `
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify(m));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user" && msg.message.content === "run") {
    out({ type: "system", subtype: "init", session_id: "claude-ctx-1", claude_code_version: "2.1.358", slash_commands: ["context"] });
    out({
      type: "control_request",
      request_id: "elicit-ctx",
      request: {
        subtype: "elicitation",
        mcp_server_name: "google_helper",
        mode: "form",
        message: "Update sheet",
        requested_schema: {
          type: "object",
          required: ["approval_choice"],
          properties: {
            approval_choice: {
              type: "string",
              title: "Allow once?",
              enum: ["ALLOW_ONCE", "DENY_ONCE"],
              enumNames: ["Allow once", "Deny"],
            },
          },
        },
      },
    });
    setTimeout(() => {
      out({ type: "result", subtype: "success", is_error: false });
    }, 120);
  }
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: fakeClaude } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "run" });
    await vi.waitFor(() => {
      expect(runtime.peekSession(sessionId)?.pendingPermissions.length).toBe(1);
    }, { timeout: 5000 });
    const clearedStart = Date.now();
    await vi.waitFor(() => {
      expect(runtime.peekSession(sessionId)?.pendingPermissions.length).toBe(0);
    }, { timeout: 1000 });
    // Must clear immediately on result, well before the 2000ms context usage timeout.
    expect(Date.now() - clearedStart).toBeLessThan(1000);
    await runtime.waitForIdle(sessionId);
  }, 15000);

  it("reuses allow_session grants across repeated Antigravity tool calls with distinct toolCallIds", async () => {
    const dir = await makeTempDir("gomsoon-chat-agy-session-grant-");
    const homeDir = join(dir, "home");
    const fakeAgy = await writeFakeCli(
      dir,
      "fake-agy-grant.mjs",
      `
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
let promptReqId = null;
const askPerm = (rpcId, callId) => out({
  id: rpcId,
  method: "session/request_permission",
  params: {
    sessionId: "agy-grant-1",
    toolCall: { toolCallId: callId, title: "Run echo hi", kind: "execute", rawInput: { command: "echo hi" } },
    options: [
      { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject-once", kind: "reject_once", name: "Deny" },
    ],
  },
});
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return out({ id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "session/new") return out({ id: msg.id, result: { sessionId: "agy-grant-1" } });
  if (msg.method === "session/prompt") {
    promptReqId = msg.id;
    askPerm(101, "call-1");
    return;
  }
  if (msg.id === 101) {
    askPerm(102, "call-2");
    return;
  }
  if (msg.id === 102) {
    out({ method: "session/update", params: { sessionId: "agy-grant-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "both-allowed" } } } });
    out({ id: promptReqId, result: {} });
  }
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { antigravity: { command: fakeAgy } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "antigravity", mode: "ask" });
    await runtime.sendTurn(sessionId, { prompt: "run twice" });
    await vi.waitFor(() => {
      expect(runtime.peekSession(sessionId)?.pendingPermissions.length).toBe(1);
    }, { timeout: 5000 });
    const perm = runtime.peekSession(sessionId)!.pendingPermissions[0]!;
    await runtime.respondPermission(sessionId, perm.id, "allow_session");
    await runtime.waitForIdle(sessionId);

    const session = runtime.peekSession(sessionId)!;
    expect(session.pendingPermissions).toEqual([]);
    expect(session.messages.at(-1)?.text).toBe("both-allowed");
  }, 15000);

  it("keeps a pending Claude confirmation alive across a result with an unread follow-up and delivers accept once", async () => {
    const dir = await makeTempDir("gomsoon-chat-claude-unread-elicit-");
    const homeDir = join(dir, "home");
    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude-unread-elicit.mjs",
      `
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify(m));
let first = null;
let steered = null;
let acceptCount = 0;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user" && !first) {
    first = msg;
    out({ type: "system", subtype: "init", session_id: "claude-unread-1", claude_code_version: "2.1.358", slash_commands: ["context"] });
    out({ type: "user", isReplay: true, message: msg.message });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Working." } } });
    return;
  }
  if (msg.type === "user" && !steered) {
    steered = msg;
    out({
      type: "control_request",
      request_id: "elicit-unread",
      request: {
        subtype: "elicitation",
        mcp_server_name: "google_helper",
        mode: "form",
        message: "Send calendar update",
        requested_schema: {
          type: "object",
          required: ["approval_choice"],
          properties: {
            approval_choice: {
              type: "string",
              title: "Allow once?",
              enum: ["ALLOW_ONCE", "DENY_ONCE"],
              enumNames: ["Allow once", "Deny"],
            },
          },
        },
      },
    });
    // Emit result before the steered follow-up uuid is acknowledged in user_message_uuids.
    out({ type: "result", subtype: "success", is_error: false, user_message_uuids: [] });
    return;
  }
  if (msg.type === "control_response" && msg.response?.request_id === "elicit-unread") {
    if (msg.response.response?.action === "accept") acceptCount += 1;
    out({ type: "user", uuid: steered.uuid, isReplay: true, message: steered.message });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "accepts=" + acceptCount } } });
    out({ type: "result", subtype: "success", is_error: false, user_message_uuids: [steered.uuid] });
    return;
  }
  if (msg.request?.subtype === "get_context_usage") {
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
  }
});
`,
    );

    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig: () =>
        DaemonConfigSchema.parse({
          providers: { claude: { command: fakeClaude } },
        }),
      resolveWorkspace: (id) =>
        id === "ws-1"
          ? { id: "ws-1", name: "repo", cwd: dir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          : null,
    });
    runtimes.push(runtime);

    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode: "full" });
    await runtime.sendTurn(sessionId, { prompt: "run" });
    await vi.waitFor(() => {
      expect(runtime.peekSession(sessionId)?.messages.at(-1)?.text).toContain("Working.");
    }, { timeout: 5000 });

    const turns = (runtime as unknown as { activeTurns: Map<string, { steer?: (prompt: string) => Promise<string> }> }).activeTurns;
    const steerPromise = turns.get(sessionId)!.steer!("follow up");

    await vi.waitFor(() => {
      expect(runtime.peekSession(sessionId)?.pendingPermissions.length).toBe(1);
    }, { timeout: 5000 });
    // Wait past the 10s CLAUDE_STEER_PICKUP_MS timer; the active confirmation card must remain pending.
    await new Promise((resolve) => setTimeout(resolve, 10_500));
    const perm = runtime.peekSession(sessionId)?.pendingPermissions[0];
    expect(perm).toBeDefined();

    await runtime.respondPermission(sessionId, perm!.id, "allow_once", true);
    await expect(steerPromise).resolves.toBe("accepted");
    await runtime.waitForIdle(sessionId);

    const session = runtime.peekSession(sessionId)!;
    expect(session.pendingPermissions).toEqual([]);
    expect(session.messages.at(-1)?.text).toContain("accepts=1");
  }, 25000);

  it.skipIf(process.platform !== "darwin")(
    "relays Antigravity confirmation over the turn socket under workspace-write sandbox while blocking sibling sockets",
    async () => {
      const net = await import("node:net");
      const dir = await makeTempDir("gomsoon-chat-agy-sandbox-confirm-");
      const homeDir = join(dir, "home");
      const wsDir = join(dir, "ws");
      await mkdir(wsDir, { recursive: true });
      const siblingSock = join(dir, "sibling.sock");
      const siblingServer = net.createServer((s) => s.end("NO"));
      await new Promise<void>((resolve) => siblingServer.listen(siblingSock, resolve));

      const fakeAgy = await writeFakeCli(
        dir,
        "fake-agy-sandbox-confirm.mjs",
        `
import net from "node:net";
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
const ask = () => new Promise((resolve) => {
  const s = net.connect(process.env.GOMSOON_CONFIRM_SOCKET);
  let buf = "";
  s.once("connect", () => s.write(JSON.stringify({
    sessionId: process.env.GOMSOON_SESSION_ID,
    token: process.env.GOMSOON_CONFIRM_TOKEN,
    toolName: "MCP google_helper",
    message: "Sandboxed Google confirmation",
    question: "Allow sandboxed write once?",
  }) + "\\n"));
  s.on("data", (c) => { buf += c; });
  s.once("error", (err) => resolve(JSON.stringify({ error: err.code || err.message })));
  s.once("close", () => resolve(buf.trim() || "closed"));
});
const probeSibling = () => new Promise((resolve) => {
  const s = net.connect(${JSON.stringify(siblingSock)});
  s.once("connect", () => { s.destroy(); resolve(false); });
  s.once("error", (err) => resolve(err.code === "EPERM" || err.code === "EACCES"));
});
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return out({ id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "session/new") return out({ id: msg.id, result: { sessionId: "agy-sb-1" } });
  if (msg.method === "session/prompt") {
    const [confirmRaw, siblingBlocked] = await Promise.all([ask(), probeSibling()]);
    out({
      method: "session/update",
      params: {
        sessionId: "agy-sb-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ confirm: JSON.parse(confirmRaw), siblingBlocked }) },
        },
      },
    });
    return out({ id: msg.id, result: {} });
  }
});
`,
      );

      try {
        const runtime = await ChatRuntimeManager.create({
          homeDir,
          getConfig: () =>
            DaemonConfigSchema.parse({
              providers: { antigravity: { command: fakeAgy } },
            }),
          resolveWorkspace: (id) =>
            id === "ws-sb"
              ? { id: "ws-sb", name: "sb-repo", cwd: wsDir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
              : null,
        });
        runtimes.push(runtime);

        const { sessionId } = await runtime.createSession({
          workspaceId: "ws-sb",
          provider: "antigravity",
          sandboxMode: "workspace-write",
        });
        await runtime.sendTurn(sessionId, { prompt: "confirm in sandbox" });
        await vi.waitFor(() => {
          expect(runtime.peekSession(sessionId)?.pendingPermissions.length).toBe(1);
        }, { timeout: 5000 });
        const perm = runtime.peekSession(sessionId)!.pendingPermissions[0]!;
        expect(perm.confirmation?.message).toBe("Sandboxed Google confirmation");
        await runtime.respondPermission(sessionId, perm.id, "allow_once", true);
        await runtime.waitForIdle(sessionId);

        const session = runtime.peekSession(sessionId)!;
        expect(session.pendingPermissions).toEqual([]);
        expect(JSON.parse(session.messages.at(-1)!.text)).toEqual({
          confirm: { answer: "allow" },
          siblingBlocked: true,
        });
      } finally {
        siblingServer.close();
      }
    },
    15000,
  );
});
