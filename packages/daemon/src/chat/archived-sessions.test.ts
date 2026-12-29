import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nextChatTitle } from "./handoff.js";
import { ChatRuntimeManager, type ChatRuntimeEvent } from "./chat-runtime.js";

const BODY = "ARCHIVED-BODY-MARKER";
let root: string;
let events: ChatRuntimeEvent[];
const runtimes: ChatRuntimeManager[] = [];

const sessionFile = (id: string) => join(root, "chat-sessions", `${id}.json`);
const saved = async (id: string) => JSON.parse(await readFile(sessionFile(id), "utf8"));

async function boot() {
  const runtime = await ChatRuntimeManager.create({
    homeDir: root,
    documentsDir: join(root, "docs"),
    getConfig: () => DaemonConfigSchema.parse({}),
    resolveWorkspace: (id) => ({ id, name: id, cwd: root, createdAt: "", updatedAt: "" }),
    onEvent: (event) => events.push(event),
  });
  runtimes.push(runtime);
  return runtime;
}

async function seed(id: string, extra: Record<string, unknown> = {}) {
  const at = "2026-01-02T00:00:00.000Z";
  await writeFile(sessionFile(id), JSON.stringify({
    sessionId: id,
    workspaceId: "ws",
    projectId: "ws",
    provider: "claude",
    nativeId: "native-1",
    title: "Old chat",
    titleSource: "manual",
    cwd: root,
    mode: "auto",
    status: "idle",
    revision: 4,
    activeTurnId: null,
    pendingPermissions: [],
    messages: [
      { id: "msg-req1", role: "user", text: `${BODY} question`, timestamp: at, streaming: false, toolCalls: [] },
      { id: "msg-answer", role: "assistant", text: `${BODY} answer`, timestamp: at, streaming: false, toolCalls: [] },
    ],
    transcriptTruncated: false,
    error: null,
    updatedAt: at,
    archivedAt: at,
    rewindHistory: {
      provider: "claude", nativeId: "native-1", cwd: root, account: null,
      anchors: [{ messageId: "msg-req1", start: "start-1", end: "end-1" }],
    },
    ...extra,
  }));
}

/** Boots while counting how often an archived transcript is parsed. */
async function bootCounting() {
  const parse = vi.spyOn(JSON, "parse");
  const runtime = await boot();
  const bodies = parse.mock.calls.filter(([text]) => String(text).includes(BODY)).length;
  parse.mockRestore();
  return { runtime, bodies };
}

const texts = (messages: readonly { text: string }[] | undefined | null) => messages?.map((m) => m.text);
const bodyTexts = [`${BODY} question`, `${BODY} answer`];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gomsoon-archived-"));
  await mkdir(join(root, "chat-sessions"));
  events = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await rm(root, { recursive: true, force: true });
});

it("does not parse an archived transcript again on later boots", async () => {
  await seed("chat-old");
  await (await boot()).dispose();

  const { runtime, bodies } = await bootCounting();

  expect(bodies).toBe(0);
  expect(runtime.listSidebarSummaries()).toMatchObject([
    { sessionId: "chat-old", title: "Old chat", revision: 4, messages: [] },
  ]);
  expect(runtime.listSessions()).toEqual([]);
  expect(runtime.isArchived("chat-old")).toBe(true);
  expect(runtime.allSessions()).toEqual([{ sessionId: "chat-old", cwd: root }]);
});

it("serves the whole archived chat on demand", async () => {
  await seed("chat-old");
  await (await boot()).dispose();
  const runtime = await boot();

  for (const session of [
    runtime.peekSession("chat-old"),
    await runtime.getSession("chat-old"),
    await runtime.readSession("chat-old"),
  ]) {
    expect(texts(session?.messages)).toEqual(bodyTexts);
    expect(session?.messages[0]?.rewind).toBe("both");
  }
});

it("reads search messages without keeping an archived body", async () => {
  await seed("chat-old");
  const runtime = await boot();

  expect(texts(await runtime.readSearchMessages("chat-old"))).toEqual(bodyTexts);
  const data = await saved("chat-old");
  data.messages[0].text = "changed on disk";
  await writeFile(sessionFile("chat-old"), JSON.stringify(data));

  expect(texts(await runtime.readSearchMessages("chat-old"))?.[0]).toBe("changed on disk");
  expect(await runtime.readSearchMessages("chat-unknown")).toBeNull();
});

it("returns a copy of an active chat's messages for search", async () => {
  await seed("chat-live", { archivedAt: undefined });
  const runtime = await boot();

  const first = await runtime.readSearchMessages("chat-live");
  expect(texts(first)).toEqual(bodyTexts);
  first![0]!.text = "mutated";

  expect(texts(await runtime.readSearchMessages("chat-live"))).toEqual(bodyTexts);
});

it("keeps the transcript and rewind history when a summary-only chat is saved", async () => {
  await seed("chat-old", { sidebarOutcome: "done" });
  await (await boot()).dispose();
  const runtime = await boot();

  await runtime.markResultSeen("chat-old");
  await runtime.archiveSession("chat-old");

  const data = await saved("chat-old");
  expect(texts(data.messages)).toEqual(bodyTexts);
  expect(data.rewindHistory.anchors).toHaveLength(1);
  expect(data.sidebarOutcome).toBeUndefined();
  for (const event of events) {
    if (event.type === "chat_session_updated") expect(texts(event.session.messages)).toEqual(bodyTexts);
  }
  expect(events).toHaveLength(2);

  await runtime.dispose();
  const { runtime: next, bodies } = await bootCounting();
  expect(bodies).toBe(0);
  expect(next.listSidebarSummaries()[0]?.revision).toBe(data.revision);
});

it("restores an archived chat with its transcript", async () => {
  await seed("chat-old");
  await (await boot()).dispose();
  const runtime = await boot();

  await runtime.unarchiveSession("chat-old");

  expect(texts(runtime.listSessions()[0]?.messages)).toEqual(bodyTexts);
  expect(events).toMatchObject([{ type: "chat_session_updated" }]);
  await runtime.dispose();
  const next = await boot();
  expect(next.isArchived("chat-old")).toBe(false);
  expect(texts(next.listSessions()[0]?.messages)).toEqual(bodyTexts);
});

it("caches a chat archived while running for the next boot", async () => {
  await seed("chat-live", { archivedAt: undefined });
  const runtime = await boot();
  await runtime.archiveSession("chat-live");
  await runtime.dispose();

  const { bodies } = await bootCounting();

  expect(bodies).toBe(0);
});

it("reads the file again when it changed since it was cached", async () => {
  await seed("chat-old");
  await (await boot()).dispose();
  await seed("chat-old", { title: "Renamed outside", revision: 9 });

  const runtime = await boot();

  expect(runtime.listSidebarSummaries()).toMatchObject([{ title: "Renamed outside", revision: 9 }]);
});

it("never writes over a transcript it cannot read", async () => {
  await seed("chat-old");
  const runtime = await boot();
  await writeFile(sessionFile("chat-old"), "{broken");

  await expect(runtime.unarchiveSession("chat-old")).rejects.toThrow();
  await expect(runtime.archiveSession("chat-old")).rejects.toThrow();

  expect(await readFile(sessionFile("chat-old"), "utf8")).toBe("{broken");
  expect(runtime.isArchived("chat-old")).toBe(true);
});

it("leaves nothing behind when an archived chat is deleted", async () => {
  await seed("chat-old");
  await (await boot()).dispose();
  const runtime = await boot();

  expect(await runtime.deleteSession("chat-old", false)).toBe("kept");

  expect(await readdir(join(root, "chat-sessions"))).toEqual([]);
  expect(await runtime.readSearchMessages("chat-old")).toBeNull();
  await runtime.dispose();
  expect((await boot()).listSidebarSummaries()).toEqual([]);
});

it("keeps the cached summary private", async () => {
  await seed("chat-old");
  await boot();

  const names = await readdir(join(root, "chat-sessions"));
  const cache = names.find((name) => name !== "chat-old.json")!;
  expect((await stat(join(root, "chat-sessions", cache))).mode & 0o777).toBe(0o600);
  expect(await readFile(join(root, "chat-sessions", cache), "utf8")).not.toContain(BODY);
});

it("recognises a message already sent to an archived chat", async () => {
  await seed("chat-old");
  const runtime = await boot();

  const sent = await runtime.sendTurn("chat-old", { prompt: "again", clientRequestId: "req1" });

  expect(sent.turnId).toBe("turn-req1");
  expect(texts(sent.session.messages)).toEqual(bodyTexts);
  await expect(runtime.sendTurn("chat-old", { prompt: "new", clientRequestId: "req2" }))
    .rejects.toThrow(/archived/i);
});

it("does not publish archived chats when follow-up settings change", async () => {
  await seed("chat-old");
  const runtime = await boot();

  await runtime.updateFollowUpSettings({ behavior: "queue" });

  expect(events).toEqual([]);
  expect(runtime.peekSession("chat-old")?.followUpSettings?.behavior).toBe("queue");
});

it("rejects a stale handoff without archiving or revoking the source", async () => {
  await seed("chat-live", { archivedAt: undefined });
  const runtime = await boot();
  const revision = runtime.peekSession("chat-live")!.revision;
  await runtime.setSessionTitle("chat-live", "New input", false);
  const revoke = vi.fn();
  await expect(runtime.archiveSession("chat-live", { revision, revoke })).rejects.toThrow();
  expect(runtime.isArchived("chat-live")).toBe(false);
  expect(revoke).not.toHaveBeenCalled();
  await runtime.archiveSession("chat-live", { revision: revision + 1, revoke });
  expect(revoke).toHaveBeenCalledOnce();
  expect(runtime.isArchived("chat-live")).toBe(true);
});

it("increments the original title without inheriting transfer labels", () => {
  expect(nextChatTitle("[handoff] [Handoff] Task - 2")).toBe("Task - 3");
  expect(nextChatTitle("[review-takeover] Review")).toBe("Review - 2");
});

it.each(["[Handoff] Task", "Old chat - 2", "archived"])("detaches only the verified successor across restarts (%s)", async title => {
  const user = { id: "msg-1", timestamp: "2026-01-02T00:00:00.000Z", role: "user", text: "/handoff" };
  await seed("old", { messages: [user, { ...user, id: "msg-2", role: "assistant", text: "Sent",
    toolCalls: [{ id: "tool-1", name: "MCP Tool create_agent", status: "done", output: '{"agentId":"new"}' }] }] });
  for (const id of ["new", "other"]) {
    await seed(id, { parentSessionId: "old", title: title === "archived" ? "[Handoff] Task" : title,
      archivedAt: title === "archived" ? "2026-01-02T00:00:00.000Z" : undefined });
  }
  for (let count = 0; count < 2; count++) {
    const runtime = await boot();
    expect(runtime.isArchived("old")).toBe(true);
    expect(runtime.peekSession("other")?.parentSessionId).toBe("old");
    expect(runtime.peekSession("new")?.title).toBe("Old chat - 2");
    expect(runtime.isArchived("new")).toBe(title === "archived");
    expect(runtime.peekSession("new")?.parentSessionId).toBeUndefined();
    expect(texts(runtime.peekSession("new")?.messages)).toEqual(bodyTexts);
    expect((await saved("new")).parentSessionId).toBeUndefined();
    await runtime.dispose();
    runtimes.pop();
  }
});

it("allows retry after a restore write fails", async () => {
  await seed("chat-old");
  const runtime = await boot();
  vi.spyOn(runtime as unknown as { persistSession: () => Promise<void> }, "persistSession")
    .mockRejectedValueOnce(new Error("Disk full"));
  await expect(runtime.unarchiveSession("chat-old")).rejects.toThrow("Disk full");
  expect(runtime.isArchived("chat-old")).toBe(true);
  await runtime.unarchiveSession("chat-old");
  expect((await saved("chat-old")).archivedAt).toBeFalsy();
});
