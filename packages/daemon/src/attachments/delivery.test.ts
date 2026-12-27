import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  ProviderAccountSchema,
  ProviderConfigSchema,
  type ChatSessionState,
} from "@gomsoon/protocol";
import { startDaemon, type DaemonOptions, type RunningDaemon } from "../index.js";

const tempDirs: string[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// A real 1x1 PNG, so the daemon recognises it as an image from its bytes.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n% attachment test\n");

interface Harness {
  daemon: RunningDaemon;
  dir: string;
  homeDir: string;
  calls: () => Promise<Array<Record<string, unknown>>>;
}

async function writeFakeCli(dir: string, name: string, source: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

async function start(
  fake: (logFile: string) => string,
  options: (cli: string, dir: string) => DaemonOptions,
  fileName = "fake-cli.mjs",
  accounts?: unknown,
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-attach-"));
  tempDirs.push(dir);
  const homeDir = join(dir, "home");
  const logFile = join(dir, "calls.jsonl");
  await mkdir(join(dir, "repo"), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  if (accounts) {
    await writeFile(join(homeDir, "accounts.json"), JSON.stringify(accounts), "utf8");
  }
  const cli = await writeFakeCli(dir, fileName, fake(logFile));
  const daemon = await startDaemon({
    homeDir,
    autoDiscoverDefaultAccounts: false,
    ...options(cli, dir),
  });
  daemons.push(daemon);
  const calls = async () =>
    (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { daemon, dir, homeDir, calls };
}

async function api<T = Record<string, unknown>>(
  daemon: RunningDaemon,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`http://${daemon.host}:${daemon.port}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function createChat(harness: Harness, provider: string): Promise<string> {
  const ws = await api<{ workspace: { id: string } }>(harness.daemon, "POST", "/api/workspaces", {
    cwd: join(harness.dir, "repo"),
    name: "repo",
  });
  const chat = await api<{ session: { sessionId: string } }>(
    harness.daemon,
    "POST",
    "/api/chat/sessions",
    { workspaceId: ws.body.workspace.id, provider },
  );
  return chat.body.session.sessionId;
}

async function upload(
  harness: Harness,
  sessionId: string,
  uploadId: string,
  name: string,
  bytes: Buffer,
): Promise<string> {
  const base = `/api/chat/sessions/${sessionId}/attachments`;
  const created = await api(harness.daemon, "POST", base, {
    uploadId,
    name,
    mimeType: name.endsWith(".png") ? "image/png" : "application/pdf",
    size: bytes.length,
  });
  expect(created.status).toBe(201);
  const done = await api<{ complete: boolean }>(harness.daemon, "PUT", `${base}/${uploadId}/chunk`, {
    offset: 0,
    data: bytes.toString("base64"),
  });
  expect(done.body.complete).toBe(true);
  return join(harness.homeDir, "attachments", sessionId, uploadId, name);
}

async function chatState(harness: Harness, sessionId: string): Promise<ChatSessionState> {
  const res = await api<{ session: ChatSessionState }>(
    harness.daemon,
    "GET",
    `/api/chat/sessions/${sessionId}`,
  );
  return res.body.session;
}

async function send(
  harness: Harness,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<ChatSessionState> {
  const sent = await api(harness.daemon, "POST", `/api/chat/sessions/${sessionId}/turns`, body);
  expect(sent.status).toBe(202);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = await chatState(harness, sessionId);
    if (state.status === "idle" || state.status === "error") return state;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("turn did not finish");
}

const fakeClaude = (logFile: string) => `
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import readline from "node:readline";

const account = basename(process.env.CLAUDE_CONFIG_DIR || "");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const content = msg.message.content;
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ account, args: process.argv.slice(2), content }) + "\\n");
  if (account === "claude-1" && JSON.stringify(content).includes("Switch please")) {
    console.log(JSON.stringify({ type: "assistant", error: "rate_limit", message: { content: [] } }));
    console.log(JSON.stringify({ type: "result", is_error: true, terminal_reason: "blocking_limit", result: "You've hit your usage limit" }));
    process.exit(1);
  }
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-" + (account || "default") }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } } }));
  console.log(JSON.stringify({ type: "result", is_error: false }));
  process.exit(0);
});
`;

const claudeOptions = (cli: string) => ({
  config: { port: 0, providers: { claude: ProviderConfigSchema.parse({ command: cli }) } },
});

const ID_1 = "upload-000000000001";
const ID_2 = "upload-000000000002";

describe("attachments reach the providers", () => {
  it("Claude gets image blocks, file paths, and read access to the chat's files", async () => {
    const harness = await start(fakeClaude, claudeOptions);
    const sessionId = await createChat(harness, "claude");
    const image = await upload(harness, sessionId, ID_1, "photo.png", PNG);
    const pdf = await upload(harness, sessionId, ID_2, "doc.pdf", PDF);

    const body = { prompt: "", attachmentIds: [ID_1, ID_2], clientRequestId: "request-attach-0001" };
    const state = await send(harness, sessionId, body);

    const [call] = await harness.calls();
    expect(call!["content"]).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") },
      },
      {
        type: "text",
        text: `Attached files (saved on this computer):\n- ${image}\n- ${pdf}`,
      },
    ]);
    expect(call!["args"]).toContain(`--add-dir=${join(harness.homeDir, "attachments", sessionId)}`);
    expect(call!["args"]).toContain("--mcp-config");
    expect(state.title).toBe("photo.png");
    expect(state.messages[0]?.text).toBe("");
    expect(state.messages[0]?.attachments).toEqual([
      { id: ID_1, name: "photo.png", mimeType: "image/png", size: PNG.length },
      { id: ID_2, name: "doc.pdf", mimeType: "application/pdf", size: PDF.length },
    ]);

    // A repeated send returns the same turn and adds nothing.
    const retried = await send(harness, sessionId, body);
    expect(retried.messages).toHaveLength(2);
    expect(await harness.calls()).toHaveLength(1);

    // A sent attachment cannot be taken back, and later turns can still read it.
    const removed = await api(harness.daemon, "DELETE", `/api/chat/sessions/${sessionId}/attachments/${ID_1}`);
    expect(removed.body).toEqual({ removed: false });
    await send(harness, sessionId, { prompt: "And now?" });
    const second = (await harness.calls())[1]!;
    expect(second["content"]).toBe("And now?");
    expect(second["args"]).toContain(`--add-dir=${join(harness.homeDir, "attachments", sessionId)}`);
  });

  it("an unfinished upload is refused and resumes from the bytes already received", async () => {
    const harness = await start(fakeClaude, claudeOptions);
    const sessionId = await createChat(harness, "claude");
    const base = `/api/chat/sessions/${sessionId}/attachments`;
    const request = { uploadId: ID_1, name: "doc.pdf", mimeType: "application/pdf", size: PDF.length };
    await api(harness.daemon, "POST", base, request);
    await api(harness.daemon, "PUT", `${base}/${ID_1}/chunk`, {
      offset: 0,
      data: PDF.subarray(0, 5).toString("base64"),
    });

    const refused = await api(harness.daemon, "POST", `/api/chat/sessions/${sessionId}/turns`, {
      prompt: "Read it",
      attachmentIds: [ID_1],
    });
    expect(refused.status).toBe(409);
    expect((await chatState(harness, sessionId)).messages).toHaveLength(0);

    const again = await api<{ received: number }>(harness.daemon, "POST", base, request);
    expect(again.body.received).toBe(5);
    await api(harness.daemon, "PUT", `${base}/${ID_1}/chunk`, {
      offset: 5,
      data: PDF.subarray(5).toString("base64"),
    });
    const state = await send(harness, sessionId, { prompt: "Read it", attachmentIds: [ID_1] });
    expect(state.messages).toHaveLength(2);
    expect(
      await readFile(join(harness.homeDir, "attachments", sessionId, ID_1, "doc.pdf")),
    ).toEqual(PDF);
  });

  it("uploads for a chat that does not exist are refused", async () => {
    const harness = await start(fakeClaude, claudeOptions);
    const res = await api(harness.daemon, "POST", "/api/chat/sessions/chat-missing/attachments", {
      uploadId: ID_1,
      name: "doc.pdf",
      mimeType: "application/pdf",
      size: 1,
    });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "chat_session_not_found" });
  });

  it("keeps attachments when the turn moves to another Claude account", async () => {
    const now = "2026-12-23T00:00:00.000Z";
    const account = (id: string) =>
      ProviderAccountSchema.parse({
        id,
        provider: "claude",
        label: id,
        kind: "isolated",
        enabled: true,
        status: "ready",
        cooldownUntil: null,
        lastError: null,
        accountHint: null,
        createdAt: now,
        updatedAt: now,
      });
    const empty = (provider: string) => ({ provider, policy: {}, accounts: [] });
    const accounts = {
      ...AccountsStateSchema.parse({
        version: 1,
        providers: {
          claude: { provider: "claude", policy: {}, accounts: [account("claude-1"), account("claude-2")] },
          codex: empty("codex"),
          gemini: empty("gemini"),
        },
      }),
      pendingOnboardingAccountIds: [],
    };
    const harness = await start(fakeClaude, claudeOptions, "fake-claude.mjs", accounts);
    const sessionId = await createChat(harness, "claude");
    const first = await upload(harness, sessionId, ID_1, "first.png", PNG);
    await send(harness, sessionId, { prompt: "Look", attachmentIds: [ID_1] });
    const second = await upload(harness, sessionId, ID_2, "second.png", PNG);
    await send(harness, sessionId, { prompt: "Switch please", attachmentIds: [ID_2] });

    const calls = await harness.calls();
    expect(calls.map((c) => c["account"])).toEqual(["claude-1", "claude-1", "claude-2"]);
    const content = calls[2]!["content"] as Array<{ type: string; text?: string }>;
    expect(content.map((block) => block.type)).toEqual(["image", "text"]);
    const text = content[1]!.text!;
    expect(text).toContain("[Account Handoff Context]");
    // Earlier files are listed by folder and name under the chat's attachment folder.
    expect(text).toContain(`- ${ID_1}/first.png\nAll in ${dirname(dirname(first))}`);
    expect(text).toContain(second);
  });

  it("Codex app-server gets local image paths", async () => {
    const harness = await start(
      (logFile) => `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
let threadConfig;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    threadConfig = msg.params.config;
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-1" } } }));
  } else if (msg.method === "turn/start") {
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ ...msg.params, threadConfig }) + "\\n");
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-1" } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } }));
  }
});
`,
      (cli) => ({
        config: { port: 0, providers: { codex: ProviderConfigSchema.parse({ command: cli }) } },
      }),
    );
    const sessionId = await createChat(harness, "codex");
    const image = await upload(harness, sessionId, ID_1, "photo.png", PNG);
    await send(harness, sessionId, { prompt: "Describe", attachmentIds: [ID_1] });

    expect((await harness.calls())[0]!["input"]).toEqual([
      { type: "text", text: `Describe\n\nAttached files (saved on this computer):\n- ${image}` },
      { type: "localImage", path: image },
    ]);
    expect(JSON.stringify((await harness.calls())[0]!["threadConfig"])).toContain("gomsoon");
  });

  it("Codex exec gets an image argument, also when resuming", async () => {
    const harness = await start(
      (logFile) => `
import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--ephemeral")) process.exit(0); // Standalone naming process.
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args: process.argv.slice(2), prompt: readFileSync(0, "utf8") }) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-exec-1" }));
console.log(JSON.stringify({ type: "turn.completed" }));
`,
      (cli) => ({
        config: {
          port: 0,
          providers: { codex: ProviderConfigSchema.parse({ command: [cli, "exec"] }) },
        },
      }),
    );
    const sessionId = await createChat(harness, "codex");
    const first = await upload(harness, sessionId, ID_1, "first.png", PNG);
    await send(harness, sessionId, { prompt: "Describe", attachmentIds: [ID_1] });
    const second = await upload(harness, sessionId, ID_2, "second.png", PNG);
    await send(harness, sessionId, { prompt: "Again", attachmentIds: [ID_2] });

    const calls = await harness.calls();
    const args = calls.map((c) => c["args"] as string[]);
    expect(args[0]!.slice(-2)).toEqual([`--image=${first}`, "-"]);
    expect(args[1]!.slice(-2)).toEqual([`--image=${second}`, "-"]);
    expect(args[1]!.join(" ")).toContain("resume thread-exec-1");
    // The agent tools connection travels with the files.
    expect(args[1]!.join(" ")).toContain("mcp_servers.gomsoon");
    expect(calls[0]!["prompt"]).toContain(`- ${first}`);
  });

  const fakeAcp = (logFile: string) => `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = (entry) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + "\\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  log({ method: msg.method, params: msg.params });
  if (msg.method === "initialize") {
    // The background naming CLI never initializes an ACP session.
    log({ method: "acp-launch", args: process.argv.slice(2) });
    reply({ protocolVersion: 1, agentCapabilities: {
      promptCapabilities: { image: true },
      sessionCapabilities: { additionalDirectories: {} },
      mcpCapabilities: { http: true },
    } });
  } else if (msg.method === "session/new") {
    reply({ sessionId: "acp-1" });
  } else if (msg.method === "session/prompt") {
    reply({ stopReason: "end_turn" });
  }
});
`;

  it.each(["antigravity", "gemini"] as const)("%s gets image blocks over ACP", async (provider) => {
    const harness = await start(
      fakeAcp,
      (cli, dir) =>
        provider === "antigravity"
          ? {
              config: { port: 0 },
              baseEnv: { ...process.env, PATH: `${dir}${delimiter}${process.env["PATH"] ?? ""}` },
            }
          : { config: { port: 0, providers: { gemini: ProviderConfigSchema.parse({ command: cli }) } } },
      provider === "antigravity" ? "agy" : "fake-gemini.mjs",
    );
    const sessionId = await createChat(harness, provider);
    const image = await upload(harness, sessionId, ID_1, "photo.png", PNG);
    await send(harness, sessionId, { prompt: "Describe", attachmentIds: [ID_1] });

    const calls = await harness.calls();
    const params = (method: string) =>
      calls.find((c) => c["method"] === method)!["params"] as Record<string, unknown>;
    expect(params("session/prompt")["prompt"]).toEqual([
      { type: "text", text: `Describe\n\nAttached files (saved on this computer):\n- ${image}` },
      { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
    ]);
    const directory = join(harness.homeDir, "attachments", sessionId);
    expect(params("session/new")["additionalDirectories"]).toEqual([directory]);
    expect(params("session/new")["mcpServers"]).toMatchObject([{ name: "gomsoon" }]);
    const spawnArgs = calls.find((c) => c["method"] === "acp-launch")!["args"] as string[];
    if (provider === "gemini") {
      expect(spawnArgs).toContain(`--include-directories=${directory}`);
    } else {
      expect(spawnArgs.join(" ")).not.toContain("--include-directories");
    }
  });
});
