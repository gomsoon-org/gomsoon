import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSessionStateSchema, type ChatSessionState } from "@gomsoon/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { migrateTitles } from "./title-migration.js";

const now = "2026-12-26T12:00:00.000Z";
const homes: string[] = [];
async function home() {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-title-"));
  homes.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true });
});

function chat(sessionId: string, title = "Task", text = "Task"): ChatSessionState {
  return ChatSessionStateSchema.parse({
    sessionId, title, workspaceId: "ws", provider: "claude", cwd: "/repo", updatedAt: now,
    messages: [
      { id: "note", role: "system", text: "A note", timestamp: now },
      { id: "first", role: "user", text, timestamp: now },
      { id: "later", role: "user", text: "Later", timestamp: now },
    ],
  });
}

it("matches only the legacy title from the first user message and passes the original text", async () => {
  const long = "a".repeat(73);
  const sessions = [
    chat("spaces", "First task", "  First\n\ttask  "),
    chat("limit", "a".repeat(72), "a".repeat(72)),
    chat("long", "a".repeat(71) + "…", long),
    chat("custom", "a".repeat(72), long),
    chat("later", "Later"),
    chat("blank", "New chat", "  "),
    { ...chat("draft"), messages: [] },
    { ...chat("archived"), archivedAt: now },
    { ...chat("imported"), importedAt: now },
  ];
  const schedule = chat("schedule");
  schedule.messages[1]!.id = "msg-schedule-run";
  sessions.push(schedule);
  for (const source of ["prompt", "manual", "generated", "ticket", "provider"] as const) {
    sessions.push({ ...chat(source), titleSource: source });
  }
  const rename = vi.fn(async (_state: ChatSessionState, _prompt: string) => {});
  await migrateTitles(await home(), sessions, rename, new AbortController().signal);
  expect(rename.mock.calls.map(([state, prompt]) => [state.sessionId, prompt])).toEqual([
    ["spaces", "  First\n\ttask  "], ["limit", "a".repeat(72)], ["long", long],
  ]);
});

it("runs serially, skips deleted chats and completes once per home even after a failed request", async () => {
  const dir = await home();
  const signal = new AbortController().signal;
  const chats = new Map(["one", "deleted", "two"].map((id) => [id, chat(id)]));
  const events: string[] = [];
  const rename = async (state: ChatSessionState) => {
    events.push("start " + state.sessionId);
    await Promise.resolve();
    events.push("end " + state.sessionId);
    if (state.sessionId === "one") {
      chats.delete("deleted");
      throw new Error("provider unavailable");
    }
  };
  await migrateTitles(dir, chats.values(), rename, signal);
  expect(events).toEqual(["start one", "end one", "start two", "end two"]);
  const later = vi.fn(async () => {});
  await migrateTitles(dir, [...chats.values(), chat("new")], later, signal);
  expect(later).not.toHaveBeenCalled();
  await migrateTitles(await home(), [chat("one")], later, signal);
  expect(later).toHaveBeenCalledOnce();
});

it("resumes interrupted work without repeating earlier attempts", async () => {
  const dir = await home();
  const chats = [chat("first"), chat("interrupted"), chat("last")];
  const controller = new AbortController();
  const calls: string[] = [];
  await migrateTitles(dir, chats, async ({ sessionId }) => {
    calls.push(sessionId);
    if (sessionId === "interrupted") controller.abort();
  }, controller.signal);
  expect(calls).toEqual(["first", "interrupted"]);
  const resumed: string[] = [];
  await migrateTitles(dir, chats, async ({ sessionId }) => {
    resumed.push(sessionId);
  }, new AbortController().signal);
  expect(resumed).toEqual(["interrupted", "last"]);
});
