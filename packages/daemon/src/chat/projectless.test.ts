import { mkdirSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CreateChatSessionRequestSchema, DaemonConfigSchema } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "./chat-runtime.js";

let root: string;
let runtime: ChatRuntimeManager;

async function start() {
  runtime = await ChatRuntimeManager.create({
    homeDir: join(root, "state"),
    documentsDir: join(root, "Documents"),
    resolveWorkspace: (id) => id === "project"
      ? { id, cwd: root, name: id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      : null,
    getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command: join(root, "cli") } } }),
  });
}

async function setup() {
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
