import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, type ChatSessionState } from "@gomsoon/protocol";
import {
  ChatRuntimeManager,
  ChatSessionArchivedError,
  type ChatRuntimeEvent,
  type ChatRuntimeOptions,
} from "./chat-runtime.js";

const NOW = "2026-12-25T01:00:00.000Z";
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A CLI that logs every run. "hang" writes half an answer and stops there; "ask" needs approval. */
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-chat-recovery-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const runLog = join(dir, "runs.log");
  const cli = join(dir, "fake-claude.mjs");
  await writeFile(runLog, "");
  await writeFile(
    cli,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify(m));
const text = (t) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: t } } });
const done = () => { out({ type: "result", subtype: "success", is_error: false }); process.exit(0); };
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_response") return done();
  if (msg.type !== "user") return;
  appendFileSync(${JSON.stringify(runLog)}, "run\\n");
  if (line.includes("Resume the interrupted task")) return done();
  if (line.includes("palette")) text("### Q8. Color\\n- **G** — Gray\\n- **H** — Blue");
  if (line.includes("choice")) text("Which project should I use?");
  if (line.includes("hang")) return text("Half of the answer");
  if (line.includes("ask")) return out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } } });
  done();
});
`,
  );
  await chmod(cli, 0o755);
  const events: ChatRuntimeEvent[] = [];
  const start = async (options: Partial<ChatRuntimeOptions> = {}) => {
    const runtime = await ChatRuntimeManager.create({
      homeDir: join(dir, "home"),
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: cli } } }),
      resolveWorkspace: (id) => ({ id, name: "repo", cwd: dir, createdAt: NOW, updatedAt: NOW }),
      onEvent: (event) => events.push(event),
      ...options,
    });
    cleanups.push(() => runtime.dispose());
    return runtime;
  };
  const savedPath = (sessionId: string) => join(dir, "home", "chat-sessions", `${sessionId}.json`);
  return {
    dir,
    events,
    start,
    runs: async () => (await readFile(runLog, "utf8")).split("\n").length - 1,
    saved: async (sessionId: string) =>
      JSON.parse(await readFile(savedPath(sessionId), "utf8")) as ChatSessionState,
    save: async (session: ChatSessionState) => {
      await mkdir(join(dir, "home", "chat-sessions"), { recursive: true });
      await writeFile(savedPath(session.sessionId), JSON.stringify(session));
    },
  };
}

/** Holds the next save until it is told how to end. */
function holdNextSave(runtime: ChatRuntimeManager) {
  let settle!: { resolve: () => void; reject: (err: Error) => void };
  const held = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  held.catch(() => {});
  const spy = vi
    .spyOn(runtime as unknown as { persistSession: () => Promise<void> }, "persistSession")
    .mockImplementationOnce(() => held);
  return { ...settle, spy };
}

const request = (prompt: string) => ({ prompt, clientRequestId: "c".repeat(32) });

describe("a chat whose turn did not end normally", () => {
  it("resumes a clean shutdown once with context, and leaves a completed chat alone", async () => {
    const { start, runs, events } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "hang", mode: "ask", model: "test-model" });
    await vi.waitFor(() => expect(events.some(e => e.type === "chat_turn_delta")).toBe(true), 5000);
    await runtime.dispose();
    const reopened = await start();
    reopened.startRecovery();
    reopened.startRecovery();
    await reopened.waitForIdle(sessionId);
    const chat = await reopened.getSession(sessionId);
    expect(chat).toMatchObject({ mode: "ask", model: "test-model", status: "idle" });
    expect(chat?.messages.at(-2)?.text).toContain("Resume the interrupted task");
    expect(chat?.restartRecovery).toBeUndefined();
    await reopened.dispose();
    (await start()).startRecovery();
    expect(await runs()).toBe(2);
  });

  it("offers only crashed running chats when disabled and never revives skipped work", async () => {
    const { start, save, runs, dir } = await setup();
    const runtime = await start();
    const base = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.dispose();
    const crashed: ChatSessionState = { ...base, status: "running", activeTurnId: "turn-x",
      messages: [
        { id: "u", text: "Write a test", role: "user", timestamp: NOW, streaming: false, toolCalls: [] },
        { id: "a", text: "", role: "assistant", timestamp: NOW, streaming: true, toolCalls: [] },
      ] };
    await save(crashed);
    await save({ ...crashed, sessionId: "later" });
    await save({ ...crashed, sessionId: "archived", archivedAt: NOW });
    await save({ ...crashed, sessionId: "permission", status: "waiting_permission" });
    const manual = await start({ getConfig: () => DaemonConfigSchema.parse({
      resumeOnStartup: false, providers: { claude: { command: join(dir, "fake-claude.mjs") } },
    }) });
    manual.startRecovery();
    expect(manual.listSidebarSummaries().filter(s => s.restartRecovery).map(s => s.sessionId).sort())
      .toEqual([base.sessionId, "later"].sort());
    expect(await runs()).toBe(0);
    expect(await manual.resumeInterrupted(base.sessionId)).toBe(true);
    expect(await manual.resumeInterrupted(base.sessionId)).toBe(false);
    await manual.waitForIdle(base.sessionId);
    await manual.dispose();
    const next = await start();
    next.startRecovery();
    expect(next.peekSession("later")?.restartRecovery).toBe("manual");
    expect(await runs()).toBe(1);
  });

  it("starts four crashed chats and lets Stop and a new message supersede queued work", async () => {
    const { start, save, runs } = await setup();
    const runtime = await start();
    const base = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.dispose();
    for (let i = 0; i < 7; i++) {
      await save({ ...base, sessionId: "recover-" + i, status: "running", activeTurnId: "turn-x",
        messages: [{ id: "a", text: "", role: "assistant", timestamp: NOW, streaming: true, toolCalls: [] }] });
    }
    const next = await start();
    next.startRecovery();
    const queued = next.listSessions().filter(s => s.restartRecovery === "queued");
    expect(queued).toHaveLength(3);
    expect(next.listSessions().filter(s => s.status === "running")).toHaveLength(4);
    await Promise.all([next.cancelTurn(queued[0]!.sessionId),
      next.sendTurn(queued[1]!.sessionId, { prompt: "new" })]);
    await vi.waitFor(async () => expect(await runs()).toBe(6), 10000);
    expect(next.peekSession(queued[0]!.sessionId)?.messages).toHaveLength(1);
    expect(next.peekSession(queued[1]!.sessionId)?.messages.at(-2)?.text).toBe("new");
    expect(next.peekSession(queued[2]!.sessionId)?.messages.at(-2)?.text).toContain("Resume");
  });

  it("says that a turn was interrupted when the daemon crashed during it", async () => {
    const { start, save } = await setup();
    const line = { timestamp: NOW, toolCalls: [], text: "" };
    await save({
      sessionId: "chat-1",
      workspaceId: "ws-1",
      provider: "claude",
      title: "Chat",
      cwd: "/repo",
      mode: "auto",
      status: "running",
      revision: 4,
      activeTurnId: "turn-2",
      pendingPermissions: [],
      messages: [
        { ...line, id: "m1", role: "user", text: "One", streaming: false },
        { ...line, id: "m2", role: "assistant", text: "First", streaming: false },
        { ...line, id: "m3", role: "user", text: "Two", streaming: false },
        { ...line, id: "m4", role: "assistant", streaming: true },
      ],
      transcriptTruncated: false,
      updatedAt: NOW,
    });
    const session = await (await start()).getSession("chat-1");
    expect(session?.status).toBe("idle");
    expect(session?.sidebarOutcome).toBe("failed");
    expect(session?.messages.map((m) => m.interrupted)).toEqual([undefined, undefined, undefined, true]);
  });

  it("says so after a clean restart too, and keeps what had arrived", async () => {
    const { start, events } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "hang" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "chat_turn_delta")).toBe(true), 5000);
    await runtime.dispose();
    const after = await (await start()).getSession(sessionId);
    expect(after?.sidebarOutcome).toBe("failed");
    expect(after?.messages.at(-1)).toMatchObject({ text: "Half of the answer", interrupted: true });
  });

  it("does not call a turn interrupted that the user stopped", async () => {
    const { start, events } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "hang" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "chat_turn_delta")).toBe(true), 5000);
    await runtime.cancelTurn(sessionId);
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)?.sidebarOutcome).toBeUndefined();
    expect((await runtime.getSession(sessionId))?.messages.at(-1)?.interrupted).toBeUndefined();
  });

  it("refuses a message that a restart kept from running, and runs it once when it is sent again", async () => {
    const { start, runs } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    const save = holdNextSave(runtime);
    const sending = runtime.sendTurn(sessionId, request("Once"));
    sending.catch(() => {});
    await vi.waitFor(() => expect(save.spy).toHaveBeenCalled());
    const closed = runtime.dispose();
    save.resolve();
    await expect(sending).rejects.toThrow("shutting down");
    await closed;

    const restarted = await start();
    expect((await restarted.getSession(sessionId))?.messages).toEqual([]);
    await restarted.sendTurn(sessionId, request("Once"));
    await restarted.waitForIdle(sessionId);
    expect(await runs()).toBe(1);
  });

  it("refuses it too when the restart comes while its files are marked as sent", async () => {
    const { start, runs } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    let marked!: () => void;
    const commit = vi.fn(() => new Promise<void>((resolve) => (marked = resolve)));
    vi.spyOn(runtime.attachments, "reserve").mockResolvedValue({ commit, release: () => {} });
    vi.spyOn(runtime.attachments, "resolve").mockResolvedValue([]);
    const sending = runtime.sendTurn(sessionId, { ...request("Once"), attachmentIds: ["a".repeat(32)] });
    sending.catch(() => {});
    await vi.waitFor(() => expect(commit).toHaveBeenCalled());
    const closed = runtime.dispose();
    marked();
    await expect(sending).rejects.toThrow("shutting down");
    await closed;

    const restarted = await start();
    await restarted.sendTurn(sessionId, request("Once"));
    await restarted.waitForIdle(sessionId);
    expect(await runs()).toBe(1);
  });

  it("lets a retry wait for the save of the first copy, and run when that save fails", async () => {
    const { start, runs, saved } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    const save = holdNextSave(runtime);
    const first = runtime.sendTurn(sessionId, request("Once"));
    first.catch(() => {});
    await vi.waitFor(() => expect(save.spy).toHaveBeenCalled());
    let answered = 0;
    const retries = [1, 2].map(() =>
      runtime.sendTurn(sessionId, request("Once")).finally(() => (answered += 1)),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(answered).toBe(0);
    save.reject(new Error("disk full"));
    await expect(first).rejects.toThrow("disk full");
    const [a, b] = await Promise.all(retries);
    expect(a!.turnId).toBe(b!.turnId);
    await runtime.waitForIdle(sessionId);
    expect(await runs()).toBe(1);
    expect((await saved(sessionId)).messages).toHaveLength(2);
  });
});

describe("archiving an imported chat", () => {
  const imported = {
    id: "sess-1",
    workspaceId: "ws-1",
    provider: "claude" as const,
    nativeId: "native-1",
    cwd: "/repo",
    title: "Imported",
    firstPromptPreview: null,
    lastPromptPreview: null,
    updatedAt: NOW,
    importedAt: NOW,
    messageCount: 1,
    transcriptTruncated: false,
  };

  for (const when of ["before", "after"] as const) {
    it(`stops a first message that was sent ${when} the stop and still loads the transcript`, async () => {
      const { start, runs } = await setup();
      let archivedAt: string | null = null;
      let loaded!: () => void;
      const loading = new Promise<void>((resolve) => (loaded = resolve));
      const runtime = await start({
        resolveImportedSession: () => ({ ...imported, archivedAt }),
        loadImportedTranscript: async () => {
          await loading;
          return null;
        },
      });
      let sending: Promise<unknown> | undefined;
      const send = () => {
        sending = runtime.sendTurn("sess-1", { prompt: "Go" });
        sending.catch(() => {});
      };
      if (when === "before") send();
      await runtime.cancelTurn("sess-1");
      if (when === "after") send();
      archivedAt = NOW;
      loaded();
      await expect(sending).rejects.toBeInstanceOf(ChatSessionArchivedError);
      expect(await runs()).toBe(0);
    });
  }
});

describe("an approval", () => {
  it("does not send the whole chat again", async () => {
    const { start, events } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude", mode: "ask" });
    await runtime.sendTurn(sessionId, { prompt: "ask" });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "chat_permission_requested")).toBe(true),
      5000,
    );
    const asked = events.findIndex((e) => e.type === "chat_permission_requested");
    const [pending] = (await runtime.getSession(sessionId))!.pendingPermissions;
    await runtime.respondPermission(sessionId, pending!.id, "allow_once");
    await runtime.waitForIdle(sessionId);
    const after = events.slice(asked).map((e) => e.type);
    expect(after.slice(0, 3)).toEqual([
      "chat_permission_requested",
      "chat_permission_resolved",
      "chat_turn_finished",
    ]);
  });
});

describe("shared sidebar results", () => {
  it("persists an unread completion and broadcasts a single read without reordering", async () => {
    const { start, events } = await setup();
    const first = await start();
    const { sessionId } = await first.createSession({ workspaceId: "ws-1", provider: "claude" });
    await first.sendTurn(sessionId, { prompt: "finish" });
    await first.waitForIdle(sessionId);
    await first.dispose();
    const runtime = await start();
    const summary = runtime.listSidebarSummaries()[0]!;
    expect(summary.sidebarOutcome).toBe("done");
    events.length = 0;
    await runtime.markResultSeen(sessionId);
    await runtime.markResultSeen(sessionId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "chat_session_updated",
      session: { sessionId, updatedAt: summary.updatedAt, revision: summary.revision + 1 },
    });
    expect(runtime.peekSession(sessionId)?.sidebarOutcome).toBeUndefined();
    await runtime.dispose();
    expect((await start()).peekSession(sessionId)?.sidebarOutcome).toBeUndefined();
  });

  it("keeps an off-screen decision pending through a read until the next turn", async () => {
    const { start } = await setup();
    const runtime = await start();
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "palette" });
    await runtime.waitForIdle(sessionId);
    expect(runtime.listSidebarSummaries()[0]?.sidebarOutcome).toBe("needs_input");
    await runtime.markResultSeen(sessionId);
    expect(runtime.peekSession(sessionId)?.sidebarOutcome).toBe("needs_input");
    await runtime.sendTurn(sessionId, { prompt: "H" });
    expect(runtime.peekSession(sessionId)?.status).toBe("running");
    expect(runtime.peekSession(sessionId)?.sidebarOutcome).toBeUndefined();
    await runtime.waitForIdle(sessionId);
    expect(runtime.listSidebarSummaries()[0]?.sidebarOutcome).toBe("done");
  });

  it("keeps questions until answered and skips unread results on screen", async () => {
    const { start } = await setup();
    const runtime = await start({ isOnScreen: () => true });
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "choice" });
    await runtime.waitForIdle(sessionId);
    await runtime.markResultSeen(sessionId);
    expect(runtime.peekSession(sessionId)?.sidebarOutcome).toBe("needs_input");
    await runtime.sendTurn(sessionId, { prompt: "first" });
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)?.sidebarOutcome).toBeUndefined();
  });

  it("keeps background work distinct from an unread answer", async () => {
    const { start } = await setup();
    const runtime = await start({ agentTools: { open: () => null, isAwaiting: () => true } });
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
    await runtime.sendTurn(sessionId, { prompt: "finish" });
    await runtime.waitForIdle(sessionId);
    expect(runtime.listSidebarSummaries()[0]?.sidebarOutcome).toBe("waiting");
  });
});
