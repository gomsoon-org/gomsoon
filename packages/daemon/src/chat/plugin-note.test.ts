import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { ChatRuntimeManager, type ChatRuntimeEvent } from "./chat-runtime.js";

const dirs: string[] = [];
const runtimes: ChatRuntimeManager[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function start(homeDir: string, events: ChatRuntimeEvent[] = []) {
  const runtime = await ChatRuntimeManager.create({
    homeDir,
    getConfig: () => DaemonConfigSchema.parse({}),
    resolveWorkspace: () => ({
      id: "ws-1",
      name: "repo",
      cwd: homeDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
    onEvent: (event) => events.push(event),
  });
  runtimes.push(runtime);
  return runtime;
}

const PLUGIN = { id: "mailer", name: "Mailer" };

async function chat() {
  const homeDir = await mkdtemp(path.join(tmpdir(), "gomsoon-note-"));
  dirs.push(homeDir);
  const events: ChatRuntimeEvent[] = [];
  const runtime = await start(homeDir, events);
  const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "claude" });
  return { homeDir, events, runtime, sessionId };
}

describe("a note a plugin leaves in a chat", () => {
  it("stays in the chat after a restart, and tells open apps", async () => {
    const { homeDir, events, runtime, sessionId } = await chat();
    await runtime.addPluginNote(sessionId, PLUGIN, { text: "Send it? — Send" });
    expect(events.at(-1)).toMatchObject({ type: "chat_session_updated" });
    await runtime.dispose();
    const again = await start(homeDir);
    expect((await again.getSession(sessionId))?.messages).toEqual([
      expect.objectContaining({ role: "system", text: "Send it? — Send", plugin: PLUGIN }),
    ]);
  });

  it("replaces the note with the same key, per plugin, and keeps the rest", async () => {
    const { runtime, sessionId } = await chat();
    await runtime.addPluginNote(sessionId, PLUGIN, { text: "one", key: "a" });
    await runtime.addPluginNote(sessionId, { id: "other", name: "Other" }, { text: "theirs", key: "a" });
    await runtime.addPluginNote(sessionId, PLUGIN, { text: "two", key: "a" });
    expect((await runtime.getSession(sessionId))?.messages.map((m) => m.text)).toEqual(["two", "theirs"]);
  });

  it("writes and tells nothing when a note says what it already says", async () => {
    const { events, runtime, sessionId } = await chat();
    await runtime.addPluginNote(sessionId, PLUGIN, { text: "Sent", key: "a" });
    const told = events.length;
    await runtime.addPluginNote(sessionId, PLUGIN, { text: "Sent", key: "a" });
    expect(events).toHaveLength(told);
  });

  it("does not take a note that could not be saved as already there", async () => {
    const { runtime, sessionId } = await chat();
    const save = vi.spyOn(runtime as unknown as { persistSession: () => Promise<void> }, "persistSession");
    for (const text of ["first", "second"]) {
      save.mockRejectedValueOnce(new Error("disk full"));
      await expect(runtime.addPluginNote(sessionId, PLUGIN, { text, key: "a" })).rejects.toThrow("disk full");
      await runtime.addPluginNote(sessionId, PLUGIN, { text, key: "a" });
    }
    expect(save).toHaveBeenCalledTimes(4);
    expect((await runtime.getSession(sessionId))?.messages.map((m) => m.text)).toEqual(["second"]);
  });

  it("keeps a newer note when saving an older one with its key fails", async () => {
    const { runtime, sessionId } = await chat();
    const save = vi.spyOn(runtime as unknown as { persistSession: () => Promise<void> }, "persistSession");
    save.mockRejectedValueOnce(new Error("disk full"));
    const older = runtime.addPluginNote(sessionId, PLUGIN, { text: "Sending", key: "a" });
    const newer = runtime.addPluginNote(sessionId, PLUGIN, { text: "Sent", key: "a" });
    await expect(older).rejects.toThrow("disk full");
    await newer;
    // What is in memory is what the next save of the chat writes.
    expect((await runtime.getSession(sessionId))?.messages.map((m) => m.text)).toEqual(["Sent"]);
  });

  it("does not mix up plugins whose ids and keys join to the same words", async () => {
    const { runtime, sessionId } = await chat();
    await runtime.addPluginNote(sessionId, { id: "a", name: "A" }, { text: "first", key: "b-c" });
    await runtime.addPluginNote(sessionId, { id: "a-b", name: "AB" }, { text: "second", key: "c" });
    expect((await runtime.getSession(sessionId))?.messages.map((m) => m.text)).toEqual(["first", "second"]);
  });

  it("keeps a bounded number of them, cut to one line", async () => {
    const { runtime, sessionId } = await chat();
    for (let i = 0; i < 102; i += 1) await runtime.addPluginNote(sessionId, PLUGIN, { text: `n${i}` });
    await runtime.addPluginNote(sessionId, PLUGIN, { text: `two\nlines ${"x".repeat(600)}` });
    const messages = (await runtime.getSession(sessionId))!.messages;
    expect(messages).toHaveLength(100);
    expect(messages[0]!.text).toBe("n3");
    expect(messages.at(-1)!.text).toMatch(/^two lines x+…$/);
    expect(messages.at(-1)!.text.length).toBe(500);
  });

  it("is refused for a chat that is archived or unknown", async () => {
    const { runtime, sessionId } = await chat();
    await runtime.archiveSession(sessionId);
    await expect(runtime.addPluginNote(sessionId, PLUGIN, { text: "late" })).rejects.toThrow("archived");
    await expect(runtime.addPluginNote("nope", PLUGIN, { text: "late" })).rejects.toThrow("not found");
  });
});
