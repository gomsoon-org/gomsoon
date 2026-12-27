import { execFileSync } from "node:child_process";
import { readFileSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DaemonConfigSchema, type ChatSessionProvider } from "@gomsoon/protocol";
import { ChatRevisionConflictError, ChatRuntimeManager, ChatTurnConflictError, ChatWorkspaceNotFoundError } from "./chat-runtime.js";

let root: string;
let runtime: ChatRuntimeManager;
const native = "01234567-1234-4567-8901-012345678901";
const updates: number[] = [];
const sessionFile = (id: string) => join(root, "chat-sessions", id + ".json");
const git = (id: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: join(root, id), encoding: "utf8" });

async function start(exec = false) {
  const cli = { command: join(root, "cli") };
  runtime = await ChatRuntimeManager.create({
    homeDir: root,
    documentsDir: join(root, "docs"),
    folderInUse: () => false,
    moveToTrash: path => renameSync(path, join(root, "Trash")),
    resolveWorkspace: id => ["a", "b"].includes(id)
      ? { id, name: id, cwd: join(root, id), createdAt: "", updatedAt: "" } : null,
    getConfig: () => DaemonConfigSchema.parse({
      providers: { claude: cli, codex: exec ? { command: [cli.command, "exec"] } : cli, gemini: cli, antigravity: cli },
    }),
    onEvent(event) {
      if (event.type === "chat_session_updated" && event.session.projectId === "b") {
        updates.push(JSON.parse(readFileSync(sessionFile(event.session.sessionId), "utf8")).revision);
      }
    },
  });
}

beforeEach(async () => {
  updates.length = 0;
  root = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-moves-")));
  for (const id of ["a", "b"]) {
    await mkdir(join(root, id));
    git(id, "init", "-q");
  }
  await writeFile(join(root, "cli"), `#!/usr/bin/env node
const fs = require("node:fs");
const native = "${native}";
const out = m => console.log(JSON.stringify(m));
const log = m => fs.appendFileSync(__dirname + "/calls", JSON.stringify([process.cwd(), m]) + "\\n");
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  if (process.argv.includes("exec")) {
    log(process.argv);
    out({type:"thread.started", thread_id:native});
    out({type:"turn.completed"});
    process.exit(0);
  }
  const {id, method, params, type} = JSON.parse(line);
  const reply = result => out({id, jsonrpc:"2.0", result});
  const fail = fs.existsSync(__dirname + "/fail");
  const cwd = fs.existsSync(__dirname + "/wrong") ? __dirname + "/a" : process.cwd();
  if (fail && ["thread/resume", "session/load"].includes(method)) {
    return out({id,jsonrpc:"2.0",error:{code:-32002,message:"Session not found"}});
  }
  if (type === "user") {
    log(process.argv);
    if (fail) {
      out({type:"result",subtype:"error",is_error:true,result:"Session not found"});
      process.exit(1);
    }
    out({type:"system",subtype:"init",session_id:native,cwd});
    if (fs.existsSync(__dirname + "/ask")) {
      return out({type:"control_request",request_id:"req",request:{
        subtype:"can_use_tool",tool_name:"Bash",input:{command:"echo hello",cwd:__dirname}
      }});
    }
  }
  if (type === "user" || type === "control_response") {
    out({type:"result",subtype:"success",result:"ok",is_error:false});
    process.exit(0);
  }
  log({method,params});
  if (method === "initialize") return reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
  if (method === "thread/start" || method === "thread/resume") {
    return reply({thread:{id:native},cwd});
  }
  if (method === "turn/start") {
    reply({turn:{id:"t"}});
    out({method:"turn/completed",params:{turn:{id:"t",status:"completed"}}});
  } else if (method === "session/prompt") {
    out({method:"session/update",params:{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}});
    reply({stopReason:"end_turn"});
  } else return reply({sessionId:native,modes:{}});
  process.exit(0);
});
`, { mode: 0o700 });
  await start();
});

afterEach(async () => {
  await runtime.dispose();
  await rm(root, { recursive: true, force: true });
});

function create(provider: ChatSessionProvider = "claude", workspaceId: string | null = "a") {
  return runtime.createSession({ workspaceId, provider, mode: "ask" });
}
async function send(id: string) {
  await runtime.sendTurn(id, { prompt: "hello" });
  await runtime.waitForIdle(id);
  return runtime.peekSession(id)!;
}
function move(id: string, projectId: string | null, revision = runtime.peekSession(id)!.revision) {
  return runtime.moveSession(id, { projectId, revision });
}

it.each(["claude", "codex", "gemini", "antigravity"] as const)(
  "resumes %s in the destination and keeps it after restart in Recents", async provider => {
    const { sessionId: id } = await create(provider);
    const first = await send(id);
    expect(first.status, first.error ?? "").toBe("idle");
    expect(first.nativeId).toBe(native);
    // Load a persisted account binding without using any provider credentials.
    await runtime.dispose();
    const binding = { nativeAccountId: "default-" + provider, activeAccountId: "default-" + provider };
    await writeFile(sessionFile(id), JSON.stringify({ ...first, ...binding }));
    await start();
    const cwd = join(root, "b");
    const moved = await move(id, "b");
    expect(updates).toEqual([moved.revision]);
    // This fixture retained the visible transcript but omitted private provider anchors.
    // Keep every message field except the action that no longer has a restore point.
    const messages = first.messages.map(({ rewind, ...message }) => {
      expect(rewind).toBe(provider === "codex" && message.role === "user" ? "conversation" : undefined);
      return message;
    });
    expect(moved).toMatchObject({ ...binding, sessionId: id, nativeId: native, mode: "ask", cwd });
    expect(moved.messages).toEqual(messages);
    expect(moved.messages.some(m => m.rewind)).toBe(false);
    const resumed = await send(id);
    expect(resumed.status).toBe("idle");
    expect(resumed.pendingDirectoryChange).toBeUndefined();
    await move(id, null);
    await runtime.dispose();
    await start();
    expect(runtime.peekSession(id)).toMatchObject({ ...binding, projectId: null, cwd, nativeId: native });
    expect((await send(id)).status).toBe("idle");
    const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line)).filter(([dir]) => dir === cwd).map(([, call]) => call);
    if (provider === "claude") {
      expect(calls).toHaveLength(2);
      for (const args of calls) {
        expect(args.join(" ")).toContain("--resume " + native);
        expect(args.join(" ")).toContain("--permission-mode manual");
      }
    } else if (provider === "codex") {
      const resumes = calls.filter(c => c.method === "thread/resume");
      expect(resumes).toHaveLength(2);
      for (const c of resumes) expect(c.params).toMatchObject({ threadId: native, cwd, runtimeWorkspaceRoots: [cwd] });
    } else {
      const modes = calls.filter(c => c.method === "session/set_mode");
      expect(modes.map(c => c.params.modeId)).toEqual(["default", "default"]);
      const loads = calls.filter(c => c.method === "session/load");
      expect(loads).toHaveLength(2);
      for (const c of loads) expect(c.params).toMatchObject({ sessionId: native, cwd });
    }
    await move(id, "a");
    expect((await send(id)).cwd).toBe(join(root, "a"));
    expect(JSON.parse((await readFile(join(root, "calls"), "utf8")).trim().split("\n").at(-1)!)[0]).toBe(join(root, "a"));
    for (const dir of ["a", "b"]) expect(git(dir, "status", "--porcelain")).toBe("");
  },
);

it.each(["claude", "codex"] as const)("rejects a %s resume reporting a different directory", async provider => {
  const { sessionId: id } = await create(provider);
  await send(id);
  await move(id, "b");
  await move(id, null);
  await runtime.dispose();
  await start();
  await writeFile(join(root, "wrong"), "");
  await writeFile(join(root, "calls"), "");
  expect(await send(id)).toMatchObject({ status: "error", pendingDirectoryChange: true });
  expect(await readFile(join(root, "calls"), "utf8")).not.toContain("turn/start");
});

it("keeps the private folder and rejects competing starts, stale requests and missing destinations", async () => {
  const { sessionId: id } = await create("claude", null);
  await runtime.sendTurn(id, { prompt: "first" });
  await expect(move(id, "a")).rejects.toThrow(ChatTurnConflictError);
  await runtime.waitForIdle(id);
  const first = runtime.peekSession(id)!;
  await writeFile(join(first.cwd, "A"), "original");
  const moving = move(id, "a");
  await expect(runtime.sendTurn(id, { prompt: "race" })).rejects.toThrow(ChatTurnConflictError);
  const moved = await moving;
  await expect(move(id, "b", first.revision)).rejects.toThrow(ChatRevisionConflictError);
  await expect(move(id, "unknown")).rejects.toThrow(ChatWorkspaceNotFoundError);
  await rm(join(root, "b"), { recursive: true });
  await expect(move(id, "b")).rejects.toThrow(ChatWorkspaceNotFoundError);
  expect(await move(id, "a")).toEqual(moved);
  expect((await move(id, null)).originalFolder).toEqual(first.originalFolder);
  expect(await readFile(join(first.cwd, "A"), "utf8")).toBe("original");
  expect(git("a", "status", "--porcelain")).toBe("");
});

it("does not publish or apply a move when the write fails", async () => {
  const first = await create();
  await rename(join(root, "chat-sessions"), join(root, "saved"));
  await expect(move(first.sessionId, "b")).rejects.toMatchObject({ code: "ENOENT" });
  expect(runtime.peekSession(first.sessionId)).toEqual(first);
  expect(updates).toEqual([]);
});

it("refuses a destination removed while the move is being saved", async () => {
  const first = await create();
  const pending = move(first.sessionId, "b");
  const check = expect(pending).rejects.toThrow(ChatWorkspaceNotFoundError);
  await rename(join(root, "b"), join(root, "gone"));
  await check;
  expect(runtime.peekSession(first.sessionId)).toEqual(first);
  expect(updates).toEqual([]);
});

it("resumes Codex exec with the same thread and read-only sandbox in the new folder", async () => {
  await runtime.dispose();
  await start(true);
  const { sessionId: id } = await create("codex");
  await send(id);
  await move(id, "b");
  expect((await send(id)).status).toBe("idle");
  const [dir, args] = JSON.parse((await readFile(join(root, "calls"), "utf8")).trim().split("\n").at(-1)!);
  expect(dir).toBe(join(root, "b"));
  expect(args.join(" ")).toContain("resume " + native);
  expect(args.join(" ")).toContain("--sandbox read-only");
});

it("drops previous session approvals even for a tool naming the same absolute folder", async () => {
  await writeFile(join(root, "ask"), "");
  const { sessionId: id } = await create();
  for (const decision of ["allow_session", "deny"] as const) {
    await runtime.sendTurn(id, { prompt: "run" });
    await expect.poll(() => runtime.peekSession(id)?.pendingPermissions.length).toBe(1);
    await runtime.respondPermission(id, runtime.peekSession(id)!.pendingPermissions[0]!.id, decision);
    await runtime.waitForIdle(id);
    if (decision === "allow_session") await move(id, "b");
  }
});

it.each(["claude", "codex", "gemini", "antigravity"] as const)(
  "never runs in the original folder if %s resume fails", async provider => {
    const { sessionId: id } = await create(provider);
    await runtime.sendTurn(id, { prompt: "keep-this-history" });
    await runtime.waitForIdle(id);
    await move(id, "b");
    await writeFile(join(root, "calls"), "");
    await writeFile(join(root, "fail"), "");
    const result = await send(id);
    const log = await readFile(join(root, "calls"), "utf8");
    for (const row of log.trim().split("\n")) expect(JSON.parse(row)[0]).toBe(join(root, "b"));
    expect(result.messages[0]?.text).toBe("keep-this-history");
    if (provider === "gemini" || provider === "antigravity") {
      expect(result.status).toBe("idle");
      expect(log).toContain("keep-this-history");
      expect(result.messages.at(-1)?.text).toContain("could not be resumed");
    } else {
      expect(result.status).toBe("error");
      expect(log).not.toContain("turn/start");
    }
  },
);

it("serializes a settings change with a move across restart", async () => {
  const { sessionId: id } = await create();
  const [moved, changed] = await Promise.all([move(id, "b"), runtime.updateSettings(id, { mode: "plan" })]);
  expect(changed.revision).toBe(moved.revision + 1);
  await runtime.dispose();
  await start();
  expect(runtime.peekSession(id)).toMatchObject({ mode: "plan", projectId: "b", cwd: join(root, "b") });
});

it("keeps Claude's own working directory behavior outside a move", async () => {
  const { sessionId: id } = await create("claude", "b");
  await send(id);
  await writeFile(join(root, "wrong"), "");
  expect((await send(id)).status).toBe("idle");
});

it("only trashes the original after moving back to Recents", async () => {
  const { sessionId: id } = await create("claude", null);
  const first = await send(id);
  await writeFile(join(first.cwd, "A"), "original");
  await move(id, "a");
  await writeFile(join(root, "a", "B"), "project");
  await move(id, null);
  await writeFile(join(root, "a", "C"), "recent");
  expect(await runtime.deletionFolder(id)).toBe(first.cwd);
  expect(await runtime.deleteSession(id, true)).toBe("trashed");
  expect(await readFile(join(root, "Trash", "A"), "utf8")).toBe("original");
  expect(await readFile(join(root, "a", "B"), "utf8")).toBe("project");
  expect(await readFile(join(root, "a", "C"), "utf8")).toBe("recent");
});
