import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ProviderConfigSchema, type ChatSessionState } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon, type RunningDaemon } from "../index.js";

const tempDirs: string[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()!.close();
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

// The texts agy 1.6.1 sends as ordinary message chunks when the quota runs out.
const notice = (resetsIn: string) =>
  `\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${resetsIn}.\n`;

const fakeAgy = (logFile: string) => `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import readline from "node:readline";
const LOG = ${JSON.stringify(logFile)};
const signedOut = Boolean(process.env.FAKE_SIGNED_OUT);
const log = (entry) => appendFileSync(LOG, JSON.stringify({ args: process.argv.slice(2), mark: process.env.AGY_MARK, ...entry }) + "\\n");
const say = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const chunk = (sessionId, text) => say({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const notice = ${notice.toString()};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  log({ method: msg.method, params: msg.params });
  const reply = (result) => say({ id: msg.id, result });
  if (msg.method === "initialize") {
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { additionalDirectories: {} } } });
  }
  if ((msg.method === "session/new" || msg.method === "session/load") && signedOut) {
    return say({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
  }
  if (msg.method === "session/new") return reply({ sessionId: "agy-session-1", modes: {} });
  if (msg.method === "session/load") {
    chunk(msg.params.sessionId, "replayed history");
    return reply({ modes: {} });
  }
  if (msg.method === "session/prompt" && JSON.stringify(msg.params.prompt).includes("context-limit")) {
    return say({ id: msg.id, error: { code: -32603, message: "Context window token limit exceeded" } });
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const text = JSON.stringify(msg.params.prompt);
    const count = readFileSync(LOG, "utf8").split("\\n").filter((l) => l.includes('"method":"session/prompt"')).length;
    if (text.includes("quota-long") && count === 1) chunk(sessionId, notice("1h0m0s"));
    else if (text.includes("quota-soon") && count === 1) chunk(sessionId, notice("1s"));
    else if (text.includes("partial-quota") && count === 1) { chunk(sessionId, "Half done. "); chunk(sessionId, notice("1s")); }
    else if (text.includes("quota-quoted")) { chunk(sessionId, notice("1h0m0s")); chunk(sessionId, "is what agy prints."); }
    else chunk(sessionId, "done");
    return reply({ stopReason: "end_turn" });
  }
  reply({});
});
`;

interface Harness {
  daemon: RunningDaemon;
  dir: string;
  homeDir: string;
  calls: (method: string) => Promise<Array<{ params: any; mark?: string; args: string[] }>>;
}

async function start(options: { env?: Record<string, string>; importId?: string } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-agy-"));
  tempDirs.push(dir);
  const homeDir = join(dir, "home");
  const repo = join(dir, "repo");
  const geminiDir = join(dir, "gemini");
  const logFile = join(dir, "calls.jsonl");
  await mkdir(homeDir, { recursive: true });
  await mkdir(repo, { recursive: true });
  if (options.importId) {
    await mkdir(join(geminiDir, "antigravity-cli", "cache"), { recursive: true });
    await writeFile(
      join(geminiDir, "antigravity-cli", "cache", "conversation_metadata.json"),
      JSON.stringify({
        conversations: {
          [options.importId]: {
            is_internal: false,
            summary: {
              ID: options.importId,
              Title: "Imported chat",
              Preview: "hello",
              NumSteps: 2,
              UpdatedAt: new Date().toISOString(),
              WorkspaceURIs: [pathToFileURL(repo).href],
            },
          },
        },
      }),
      "utf8",
    );
  }
  const cli = join(dir, "fake-agy.mjs");
  await writeFile(cli, fakeAgy(logFile), "utf8");
  await chmod(cli, 0o755);
  const daemon = await startDaemon({
    homeDir,
    autoDiscoverDefaultAccounts: false,
    scannerRoots: { geminiDir, claudeDir: join(dir, "claude"), codexDir: join(dir, "codex") },
    config: {
      port: 0,
      providers: {
        antigravity: ProviderConfigSchema.parse({
          command: cli,
          env: { AGY_MARK: "antigravity", ...options.env },
        }),
        gemini: ProviderConfigSchema.parse({ env: { AGY_MARK: "gemini" } }),
      },
    },
  });
  daemons.push(daemon);
  const calls = async (method: string) =>
    (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.method === method);
  return { daemon, dir, homeDir, calls };
}

async function api<T = any>(
  harness: Harness,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`http://${harness.daemon.host}:${harness.daemon.port}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function createChat(harness: Harness): Promise<string> {
  const ws = await api(harness, "POST", "/api/workspaces", {
    cwd: join(harness.dir, "repo"),
    name: "repo",
  });
  const chat = await api(harness, "POST", "/api/chat/sessions", {
    workspaceId: ws.body.workspace.id,
    provider: "antigravity",
  });
  return chat.body.session.sessionId;
}

async function chatState(harness: Harness, sessionId: string): Promise<ChatSessionState> {
  return (await api(harness, "GET", `/api/chat/sessions/${sessionId}`)).body.session;
}

async function waitFor(
  harness: Harness,
  sessionId: string,
  done: (state: ChatSessionState) => boolean,
): Promise<ChatSessionState> {
  const deadline = Date.now() + 10_000;
  let state = await chatState(harness, sessionId);
  while (!done(state)) {
    if (Date.now() > deadline) throw new Error(`timed out in status ${state.status}`);
    await new Promise((r) => setTimeout(r, 25));
    state = await chatState(harness, sessionId);
  }
  return state;
}

const finished = (state: ChatSessionState) => state.status === "idle" || state.status === "error";
const waiting = (state: ChatSessionState) => state.status === "waiting_for_quota";

async function send(harness: Harness, sessionId: string, body: Record<string, unknown>) {
  const sent = await api(harness, "POST", `/api/chat/sessions/${sessionId}/turns`, body);
  expect(sent.status).toBe(202);
}

const reply = (state: ChatSessionState) => state.messages.at(-1)!.text;

describe("Antigravity chat turns", () => {
  it("runs with the chosen model and effort, using the Antigravity settings", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "hi", model: "gemini-4-neon", reasoningEffort: "low" });
    const state = await waitFor(harness, sessionId, finished);

    expect(reply(state)).toBe("done");
    const [setModel] = await harness.calls("session/set_model");
    expect(setModel!.params.modelId).toBe("gemini-4-neon-low");
    expect(setModel!.mark).toBe("antigravity");
    expect(setModel!.args).toContain("acp");
  });

  it("waits for the reset instead of saving the quota notice as the answer", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    const before = Date.now();
    await send(harness, sessionId, { prompt: "quota-long", model: "gemini-4-neon-low" });
    const state = await waitFor(harness, sessionId, waiting);

    expect(state.quotaWait).toMatchObject({
      provider: "antigravity",
      targetAccountLabel: "Antigravity Gemini quota",
    });
    const resumeAt = Date.parse(state.quotaWait!.resumeAt);
    expect(resumeAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(resumeAt).toBeLessThan(Date.now() + 3_610_000);
    expect(reply(state)).toBe("");
  });

  it("names the Claude and GPT quota for those models", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "quota-long", model: "claude-sonnet-5-5-low" });
    const state = await waitFor(harness, sessionId, waiting);
    expect(state.quotaWait?.targetAccountLabel).toBe("Antigravity Claude/GPT quota");
  });

  it("resumes on its own after the reset, in the same conversation", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "quota-soon" });
    await waitFor(harness, sessionId, waiting);
    const state = await waitFor(harness, sessionId, finished);

    expect(state.status).toBe("idle");
    expect(state.quotaWait).toBeNull();
    expect(reply(state)).toBe("done");
    const loads = await harness.calls("session/load");
    expect(loads.map((c) => c.params.sessionId)).toEqual(["agy-session-1"]);
    expect(await harness.calls("session/prompt")).toHaveLength(2);
  });

  it("asks to continue when the quota ran out partway through", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "partial-quota" });
    await waitFor(harness, sessionId, waiting);
    const state = await waitFor(harness, sessionId, finished);

    expect(reply(state)).toMatch(/^Half done\. .*done$/s);
    const second = (await harness.calls("session/prompt"))[1]!;
    expect(JSON.stringify(second.params.prompt)).toContain("Continue fulfilling");
  });

  it("retries at once when asked", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "quota-long" });
    await waitFor(harness, sessionId, waiting);

    const retried = await api(harness, "POST", `/api/chat/sessions/${sessionId}/retry-quota`);
    expect(retried.body).toEqual({ retried: true });
    const state = await waitFor(harness, sessionId, finished);
    expect(reply(state)).toBe("done");

    const again = await api(harness, "POST", `/api/chat/sessions/${sessionId}/retry-quota`);
    expect(again.body).toEqual({ retried: false });
  });

  it("stops waiting when the turn is cancelled or a new message arrives", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "quota-long" });
    await waitFor(harness, sessionId, waiting);
    await api(harness, "POST", `/api/chat/sessions/${sessionId}/cancel`, {});
    const cancelled = await waitFor(harness, sessionId, finished);
    expect(cancelled.quotaWait).toBeNull();
    expect(reply(cancelled)).toBe("[Turn stopped by user]");
    expect(await harness.calls("session/prompt")).toHaveLength(1);

    const second = await start();
    const otherId = await createChat(second);
    await send(second, otherId, { prompt: "quota-long" });
    await waitFor(second, otherId, waiting);
    await send(second, otherId, { prompt: "something else" });
    const state = await waitFor(second, otherId, finished);
    expect(state.messages).toHaveLength(4);
    expect(reply(state)).toBe("done");
  });

  it("keeps an answer that only quotes the notice", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "quota-quoted" });
    const state = await waitFor(harness, sessionId, finished);
    expect(state.status).toBe("idle");
    expect(reply(state)).toBe(`${notice("1h0m0s")}is what agy prints.`);
  });

  it("stops with the reason on an error that is not about quota", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "context-limit" });
    const state = await waitFor(harness, sessionId, finished);
    expect(state.status).toBe("error");
    expect(state.error).toContain("Context window token limit exceeded");
  });

  it("keeps the model and effort together for later turns", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "hi", model: "gemini-4-neon", reasoningEffort: "low" });
    const state = await waitFor(harness, sessionId, finished);
    // The composer lists one choice per model and effort, and sends the ID alone.
    expect(state.model).toBe("gemini-4-neon-low");
  });

  it("stops with a clear reason when agy is signed out", async () => {
    const harness = await start({ env: { FAKE_SIGNED_OUT: "1" } });
    const sessionId = await createChat(harness);
    await send(harness, sessionId, { prompt: "hi" });
    const state = await waitFor(harness, sessionId, finished);
    expect(state.status).toBe("error");
    expect(state.error).toMatch(/not signed in.*`agy`/);
  });

  it("continues an imported session in the same conversation", async () => {
    const harness = await start({ importId: "imported-conversation-1" });
    const imported = await api(harness, "POST", "/api/sessions/import", {
      provider: "antigravity",
      nativeId: "imported-conversation-1",
      newWorkspace: true,
    });
    expect(imported.status).toBe(201);
    const sessionId = imported.body.session.id;

    await send(harness, sessionId, { prompt: "and then?" });
    const state = await waitFor(harness, sessionId, finished);
    expect(reply(state)).toBe("done");
    expect(state.nativeId).toBe("imported-conversation-1");
    const [prompt] = await harness.calls("session/prompt");
    expect(prompt!.params.sessionId).toBe("imported-conversation-1");
    expect(await harness.calls("session/new")).toHaveLength(0);
  });

  it("still delivers attachments, also on the retry after a quota wait", async () => {
    const harness = await start();
    const sessionId = await createChat(harness);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
      "base64",
    );
    const uploadId = "upload-000000000001";
    const base = `/api/chat/sessions/${sessionId}/attachments`;
    await api(harness, "POST", base, { uploadId, name: "a.png", mimeType: "image/png", size: png.length });
    await api(harness, "PUT", `${base}/${uploadId}/chunk`, { offset: 0, data: png.toString("base64") });
    await send(harness, sessionId, { prompt: "quota-soon", attachmentIds: [uploadId] });
    await waitFor(harness, sessionId, waiting);
    await waitFor(harness, sessionId, finished);

    const folder = join(harness.homeDir, "attachments", sessionId);
    const prompts = await harness.calls("session/prompt");
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt.params.prompt).toContainEqual(expect.objectContaining({ type: "image" }));
      expect(JSON.stringify(prompt.params.prompt)).toContain(join(folder, uploadId, "a.png"));
    }
    const [created] = await harness.calls("session/new");
    const [loaded] = await harness.calls("session/load");
    expect(created!.params.additionalDirectories).toEqual([folder]);
    expect(loaded!.params.additionalDirectories).toEqual([folder]);
  });
});
