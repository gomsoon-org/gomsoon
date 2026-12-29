import { mkdirSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CreateChatSessionRequestSchema, DaemonConfigSchema } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "./chat-runtime.js";

let blocked: string | undefined;
let unavailable = false;
let trashCalls: string[] = [];
let root: string;
let runtime: ChatRuntimeManager;

async function start() {
  runtime = await ChatRuntimeManager.create({
    homeDir: join(root, "state"),
    folderInUse: path => path === blocked,
    moveToTrash: path => {
      trashCalls.push(path);
      if (unavailable) throw new Error("no Trash");
      renameSync(path, join(root, "Trash"));
    },
    documentsDir: join(root, "Documents"),
    resolveWorkspace: (id) => id === "project"
      ? { id, cwd: root, name: id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      : null,
    getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: join(root, "cli") } } }),
  });
}

async function setup() {
  blocked = undefined;
  trashCalls = [];
  unavailable = false;
  root = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-private-")));
  await writeFile(join(root, "cli"), `#!/usr/bin/env node
process.stdin.once("data", () => {
  require("node:fs").appendFileSync("ran", process.cwd() + "\\n");
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
  process.exit(0);
});
`, { mode: 0o700 });
  await start();
}

afterEach(async () => {
  await runtime.dispose();
  await rm(root, { recursive: true, force: true });
});

const request = { workspaceId: null, provider: "claude", mode: "ask" } as const;
const turn = { prompt: "Hello", clientRequestId: "one_request_only" };

it("allocates on first accepted send, isolates equal names and reuses a saved turn after restart", async () => {
  await setup();
  expect(CreateChatSessionRequestSchema.safeParse({ provider: "claude" }).success).toBe(false);
  const input = CreateChatSessionRequestSchema.parse({ ...request, title: "../../a:b?*\\café" });
  const a = await runtime.createSession(input);
  const b = await runtime.createSession(input);
  expect(a.projectId).toBeNull();
  expect(a.cwd).toBe("");
  await expect(runtime.sendTurn(a.sessionId, { ...turn, mode: "full" }, { noWiderAccess: true })).rejects.toThrow();
  await expect(readdir(join(root, "Documents"))).rejects.toMatchObject({ code: "ENOENT" });
  const [first, retry, other] = await Promise.all([a, a, b].map(s => runtime.sendTurn(s.sessionId, turn)));
  expect(first.turnId).toBe(retry.turnId);
  expect(first.session.cwd).not.toBe(other.session.cwd);
  for (const { session } of [first, other]) {
    await runtime.waitForIdle(session.sessionId);
    expect(dirname(dirname(session.cwd))).toBe(join(root, "Documents", "Gomsoon"));
    expect(basename(dirname(session.cwd))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(basename(session.cwd)).toContain("café");
    expect(basename(session.cwd)).not.toMatch(/[\\:?*]/);
    expect(session.originalFolder).toMatchObject({ path: session.cwd, sessionId: session.sessionId });
    expect(await readFile(join(session.cwd, "ran"), "utf8")).toBe(session.cwd + "\n");
  }
  await runtime.dispose();
  await start();
  const again = await runtime.sendTurn(a.sessionId, turn);
  expect(again.session.originalFolder).toEqual(first.session.originalFolder);
  expect(again.session.projectId).toBeNull();
  expect(await readdir(dirname(first.session.cwd))).toHaveLength(2);
  const child = await runtime.createSession(
    { ...request, workspaceId: first.session.workspaceId }, { parentSessionId: a.sessionId },
  );
  expect(child.projectId).toBeNull();
  expect(child.originalFolder).toBeUndefined();
  expect(child.cwd).toBe(first.session.cwd);
  await expect(runtime.createSession({ ...request, workspaceId: child.workspaceId })).rejects.toThrow();
  await rename(first.session.cwd, join(root, "old"));
  await mkdir(first.session.cwd);
  await expect(runtime.sendTurn(a.sessionId, { prompt: "next" })).rejects.toThrow();
  await expect(runtime.sendTurn(child.sessionId, turn)).rejects.toThrow();
  expect(await readdir(first.session.cwd)).toEqual([]);
});

it("rejects linked roots without launching and permits a clean retry", async () => {
  await setup();
  const a = await runtime.createSession({ ...request, title: "..." });
  const docs = join(root, "Documents");
  await mkdir(docs);
  await symlink(root, join(docs, "Gomsoon"));
  await expect(runtime.sendTurn(a.sessionId, turn)).rejects.toThrow();
  expect(runtime.peekSession(a.sessionId)?.messages).toEqual([]);
  expect(await readdir(root)).toEqual(["Documents", "cli", "state"]);
  await rm(join(docs, "Gomsoon"));
  const { session } = await runtime.sendTurn(a.sessionId, turn);
  await runtime.waitForIdle(a.sessionId);
  expect(basename(session.cwd)).toBe("Chat");
  expect(await readFile(join(session.cwd, "ran"), "utf8")).toBe(session.cwd + "\n");
});

it("keeps legacy assignments and refuses unknown project IDs", async () => {
  await setup();
  await expect(runtime.createSession({ ...request, workspaceId: "missing" })).rejects.toThrow();
  const old = await runtime.createSession({ ...request, workspaceId: "project" });
  await runtime.dispose();
  const file = join(root, "state", "chat-sessions", old.sessionId + ".json");
  const data = JSON.parse(await readFile(file, "utf8"));
  delete data.projectId;
  await writeFile(file, JSON.stringify(data));
  await start();
  expect(runtime.peekSession(old.sessionId)).toMatchObject({ projectId: "project", cwd: root });
});

it("recovers the same reservation if the first transcript save fails before restart", async () => {
  await setup();
  const draft = await runtime.createSession(request);
  const file = join(root, "state", "chat-sessions", draft.sessionId + ".json");
  await rename(file, file + ".saved");
  await mkdir(file);
  await expect(runtime.sendTurn(draft.sessionId, turn)).rejects.toThrow();
  const path = runtime.peekSession(draft.sessionId)!.cwd;
  expect(await readdir(path)).toEqual([]);
  await runtime.dispose();
  await rm(file, { recursive: true });
  await rename(file + ".saved", file);
  await start();
  const { session } = await runtime.sendTurn(draft.sessionId, turn);
  await runtime.waitForIdle(draft.sessionId);
  expect(session.cwd).toBe(path);
  expect(await readFile(join(path, "ran"), "utf8")).toBe(path + "\n");
});

it("checks the directory again after admission, before launching the CLI", async () => {
  await setup();
  const draft = await runtime.createSession(request);
  const sending = runtime.sendTurn(draft.sessionId, turn);
  const path = runtime.peekSession(draft.sessionId)!.cwd;
  renameSync(path, join(root, "old"));
  mkdirSync(path);
  await sending;
  await runtime.waitForIdle(draft.sessionId);
  expect(await readdir(path)).toEqual([]);
  expect(runtime.peekSession(draft.sessionId)?.status).toBe("error");
});

it("recognizes the same folder after the volume device number changes", async () => {
  await setup();
  const draft = await runtime.createSession(request);
  await runtime.sendTurn(draft.sessionId, turn);
  await runtime.waitForIdle(draft.sessionId);
  await runtime.dispose();
  const file = join(root, "state", "chat-sessions", draft.sessionId + ".json");
  const data = JSON.parse(await readFile(file, "utf8"));
  data.originalFolder.device = "999999999";
  await writeFile(file, JSON.stringify(data));
  await start();
  const next = await runtime.sendTurn(draft.sessionId, { prompt: "next" });
  await runtime.waitForIdle(draft.sessionId);
  expect(next.session.cwd).toBe(data.cwd);
  expect(await readFile(join(data.cwd, "ran"), "utf8")).toBe((data.cwd + "\n").repeat(2));
});

it("retries an interrupted reservation only while the target is absent", async () => {
  await setup();
  const draft = await runtime.createSession(request);
  const file = join(root, "state", "chat-sessions", draft.sessionId + ".json.reservation");
  const path = join(root, "Documents", "Gomsoon", "2025-01-01", "Old title");
  await mkdir(path, { recursive: true });
  await writeFile(file, JSON.stringify({ sessionId: draft.sessionId, path }));
  await expect(runtime.sendTurn(draft.sessionId, turn)).rejects.toThrow();
  expect(await readdir(path)).toEqual([]);
  await rename(path, join(root, "old"));
  const { session } = await runtime.sendTurn(draft.sessionId, turn);
  await runtime.waitForIdle(draft.sessionId);
  expect(session.cwd).toBe(path);
  expect(await readFile(join(path, "ran"), "utf8")).toBe(path + "\n");
});

it("never publishes an incomplete reservation when its initial write fails", async () => {
  await setup();
  const draft = await runtime.createSession(request);
  const file = join(root, "state", "chat-sessions", draft.sessionId + ".json.reservation");
  await mkdir(file + ".tmp");
  await expect(runtime.sendTurn(draft.sessionId, turn)).rejects.toThrow();
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  await rm(file + ".tmp", { recursive: true });
  await writeFile(file + ".tmp", "{");
  const { session } = await runtime.sendTurn(draft.sessionId, turn);
  await runtime.waitForIdle(draft.sessionId);
  expect(await readFile(join(session.cwd, "ran"), "utf8")).toBe(session.cwd + "\n");
});

it("keeps archived Recents discoverable after restart without listing them for agents", async () => {
  await setup();
  const draft = await runtime.createSession(request);
  await runtime.archiveSession(draft.sessionId);
  await runtime.dispose();
  await start();
  expect(runtime.listSessionSummaries()).toEqual([]);
  expect(runtime.listSidebarSummaries()).toMatchObject([
    { sessionId: draft.sessionId, projectId: null, archivedAt: expect.any(String), messages: [] },
  ]);
  await runtime.unarchiveSession(draft.sessionId);
  expect(runtime.listSessionSummaries()).toMatchObject([{ sessionId: draft.sessionId, cwd: "" }]);
});

it("keeps an archived folder by default and never repeats deletion", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const { session } = await runtime.sendTurn(id, turn);
  await runtime.waitForIdle(id);
  await runtime.archiveSession(id);
  expect(await runtime.deletionFolder(id)).toBe(session.cwd);
  expect(await runtime.deleteSession(id, false)).toBe("kept");
  await expect(runtime.deleteSession(id, true)).rejects.toThrow();
  await runtime.dispose();
  await start();
  expect(await runtime.getSession(id)).toBeNull();
  expect(await readFile(join(session.cwd, "ran"), "utf8")).toContain(session.cwd);
});

it("preserves a shared private workspace across owner deletion and restart", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const { session } = await runtime.sendTurn(id, turn);
  await runtime.waitForIdle(id);
  const child = await runtime.createSession({ ...request, workspaceId: session.workspaceId }, { parentSessionId: id });
  expect(await runtime.deletionFolder(id)).toBeNull();
  expect(await runtime.deleteSession(id, true)).toBe("protected");
  await runtime.dispose();
  await start();
  expect(runtime.peekSession(id)).toBeNull();
  await runtime.sendTurn(child.sessionId, turn);
  await runtime.waitForIdle(child.sessionId);
  expect((await readFile(join(session.cwd, "ran"), "utf8")).trim().split("\n")).toHaveLength(2);
});

it.each(["link", "replacement", "busy", "unavailable", "trash"])("rechecks %s at confirmation", async kind => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const { session: { cwd } } = await runtime.sendTurn(id, turn);
  await runtime.waitForIdle(id);
  expect(await runtime.deletionFolder(id)).toBe(cwd);
  if (kind === "link" || kind === "replacement") {
    await rename(cwd, cwd + "-saved");
    if (kind === "link") await symlink(root, cwd);
    else await mkdir(cwd);
  }
  if (kind === "busy") blocked = cwd;
  if (kind === "unavailable") unavailable = true;
  expect(await runtime.deleteSession(id, true)).toBe(
    kind === "trash" ? "trashed" : kind === "unavailable" ? "unavailable" : "protected",
  );
  expect(await readFile(join(root, "cli"), "utf8")).toContain("node");
  expect(await readdir(kind === "trash" ? join(root, "Trash") : cwd)).toBeDefined();
  expect(trashCalls).toEqual(["trash", "unavailable"].includes(kind) ? [cwd] : []);
});

it("retains the chat if stopping fails and rejects a racing send during deletion", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const cancel = runtime.cancelTurn.bind(runtime);
  runtime.cancelTurn = async () => { throw new Error("stop failed"); };
  await expect(runtime.deleteSession(id, false)).rejects.toThrow("stop failed");
  expect(runtime.peekSession(id)).toBeTruthy();
  runtime.cancelTurn = cancel;
  const deleting = runtime.deleteSession(id, false);
  await expect(runtime.sendTurn(id, turn)).rejects.toThrow();
  await deleting;
  expect(await runtime.getSession(id)).toBeNull();
});

it("does not resurrect a deleted chat when an earlier archive finishes late", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const cancel = runtime.cancelTurn.bind(runtime);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  runtime.cancelTurn = async () => { await pending; return false; };
  const archiving = runtime.archiveSession(id);
  runtime.cancelTurn = cancel;
  await runtime.deleteSession(id, false);
  finish();
  await expect(archiving).rejects.toThrow();
  await runtime.dispose();
  await start();
  expect(runtime.peekSession(id)).toBeNull();
});

it("keeps files if the folder becomes protected while deletion waits", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const { session } = await runtime.sendTurn(id, turn);
  await runtime.waitForIdle(id);
  expect(await runtime.deletionFolder(id)).toBe(session.cwd);
  const deleting = runtime.deleteSession(id, true);
  blocked = session.cwd;
  expect(await deleting).toBe("protected");
  expect(trashCalls).toEqual([]);
});

it("stops an admitted turn on confirmation, never on preview", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const sending = runtime.sendTurn(id, turn);
  expect(await runtime.deletionFolder(id)).toBeNull();
  expect(runtime.isBusy(id)).toBe(true);
  const deleting = runtime.deleteSession(id, false);
  const { session } = await sending;
  expect(await deleting).toBe("kept");
  expect(runtime.isBusy(id)).toBe(false);
  expect(await readdir(session.cwd)).toEqual([]);
  expect(runtime.peekSession(id)).toBeNull();
});

it("keeps the chat if the provider's stop hook fails", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const sending = runtime.sendTurn(id, turn);
  runtime["activeTurns"].get(id)!.cancelHook = () => { throw new Error("could not stop"); };
  await expect(runtime.deleteSession(id, false)).rejects.toThrow();
  await sending;
  expect(runtime.peekSession(id)).toBeTruthy();
});

it("retains the deletion action for archived project chats in the sidebar", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession({ ...request, workspaceId: "project" });
  await runtime.archiveSession(id);
  expect(runtime.listSessionSummaries()).toEqual([]);
  expect(runtime.listSidebarSummaries()).toMatchObject([{ sessionId: id, projectId: "project" }]);
  expect(await runtime.deleteSession(id, true)).toBe("protected");
  expect(trashCalls).toHaveLength(0);
});

it("rechecks an identified reservation after a crash before first save", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const file = join(root, "state", "chat-sessions", id + ".json");
  const draft = await readFile(file);
  const { session } = await runtime.sendTurn(id, turn);
  await runtime.waitForIdle(id);
  await runtime.dispose();
  await writeFile(file, draft);
  await writeFile(file + ".reservation", JSON.stringify(session.originalFolder));
  await start();
  expect(await runtime.deletionFolder(id)).toBe(session.cwd);
  expect(await runtime.deleteSession(id, true)).toBe("trashed");
  await expect(readFile(file + ".reservation")).rejects.toMatchObject({ code: "ENOENT" });
});

it("protects a nested repository created after preview, including a linked worktree marker", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const { session: { cwd } } = await runtime.sendTurn(id, turn);
  await runtime.waitForIdle(id);
  expect(await runtime.deletionFolder(id)).toBe(cwd);
  const repo = join(cwd, "src", "nested");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, ".git"), "gitdir: elsewhere");
  expect(await runtime.deletionFolder(id)).toBeNull();
  expect(await runtime.deleteSession(id, true)).toBe("protected");
  expect(await readFile(join(repo, ".git"), "utf8")).toBe("gitdir: elsewhere");
  expect(trashCalls).toHaveLength(0);
});

it("protects files tracked by a repository above the chat directory", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const { session: { cwd } } = await runtime.sendTurn(id, turn);
  await runtime.waitForIdle(id);
  await mkdir(join(dirname(cwd), ".git"));
  expect(await runtime.deletionFolder(id)).toBeNull();
  expect(await runtime.deleteSession(id, true)).toBe("protected");
  expect(await readFile(join(cwd, "ran"), "utf8")).toContain(cwd);
});

it("keeps a chat visible across restart when the archive stop hook fails", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const sending = runtime.sendTurn(id, turn);
  runtime["activeTurns"].get(id)!.cancelHook = () => { throw new Error("could not stop"); };
  await expect(runtime.archiveSession(id)).rejects.toThrow();
  await sending;
  expect(runtime.isArchived(id)).toBe(false);
  await runtime.dispose();
  await start();
  expect(runtime.peekSession(id)).toBeTruthy();
  expect(runtime.isArchived(id)).toBe(false);
});

it("rejects sends while the imported archive index is being saved", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const release = runtime.beginArchive(id);
  try {
    expect(runtime.isArchived(id)).toBe(false);
    await expect(runtime.sendTurn(id, turn)).rejects.toThrow(/archived/i);
  } finally { release(); }
  expect(runtime.isBusy(id)).toBe(false);
});

it("releases the archive guard when the provider never acknowledges cancellation", async () => {
  await setup();
  const { sessionId: id } = await runtime.createSession(request);
  const sending = runtime.sendTurn(id, turn);
  runtime["activeTurns"].get(id)!.cancelHook = () => new Promise(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const failed = expect(runtime.archiveSession(id)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(7000);
    await failed;
  } finally { vi.useRealTimers(); }
  await sending;
  expect(runtime.isArchived(id)).toBe(false);
  expect(runtime.isBusy(id)).toBe(false);
});
