import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ProviderConfigSchema, type ChatSessionState } from "@gomsoon/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { appendFileSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import readline from "node:readline";
const LOG = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
const root = args.includes("--gemini-dir") ? args[args.indexOf("--gemini-dir")+1] : process.env.HOME + "/.gemini";
const signedOut = Boolean(process.env.FAKE_SIGNED_OUT) || (process.env.EXPIRE_MAIN && !root.includes("/accounts/"));
const log = (entry) => appendFileSync(LOG, JSON.stringify({ home: process.env.HOME, args: process.argv.slice(2), mark: process.env.AGY_MARK, accountDir: process.env.GOMSOON_ACCOUNT_DIR, limit: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE, ...entry }) + "\\n");
if (args.includes("--status")) {
  if (!existsSync(root + "/antigravity-cli/example")) process.exit(1);
  console.log("Signed in as " + readFileSync(root + "/antigravity-cli/example", "utf8") + " (Google OAuth).");
  process.exit(0);
}
if (args.includes("--login")) {
  log({method:"login", params:{root}});
  if (!args.includes("--gemini-dir") || !root.includes("/accounts/")) process.exit(3);
  console.log("Open https://accounts.google.com/o/oauth2/v2/auth?client_id=test");
  process.stdin.once("data", () => {
    mkdirSync(root + "/antigravity-cli", {recursive:true});
    writeFileSync(root + "/antigravity-cli/example", "backup@example.com");
    process.exit(0);
  });
  await new Promise(() => {});
}
if (args.includes("--disable-slash-commands")) {
  if (!args.includes("--no-server")) process.exit(4);
  log({method:"naming"});
  process.exit(0);
}
if (args.includes("models")) {
  log({method:"models", params:{root}});
  if (process.env.NO_MAIN_MODELS && !root.includes("/accounts/")) {
    console.error("Please sign in");
    process.exit(1);
  }
  if (process.env.LOW_ONLY && !root.includes("/accounts/")) {
    console.log("gemini-4-neon-high\\tGemini Neon (High)");
  }
  console.log("gemini-4-neon-low\\tGemini Neon (Low)");
  process.exit(0);
}
const say = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const chunk = (sessionId, text) => say({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const notice = ${notice.toString()};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  log({ method: msg.method, params: msg.params });
  const reply = (result) => say({ id: msg.id, result });
  if (msg.method === "initialize") {
    return reply({ protocolVersion: 1, agentInfo: { version: "1.6.4" }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { additionalDirectories: {} } } });
  }
  if ((msg.method === "session/new" || msg.method === "session/load") && signedOut) {
    return say({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
  }
  if (msg.method === "session/new" && process.env.FAIL_BACKUP && root.includes("/accounts/")) {
    const timer = setInterval(() => {
      if (existsSync(LOG + ".recovered")) {
        clearInterval(timer);
        say({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      }
    }, 20);
    return;
  }
  const update = (update) => say({ method: "session/update", params: { sessionId: "agy-session-1", update } });
  const commands = () => update({ sessionUpdate: "available_commands_update", availableCommands: [{name:"compact"}] });
  if (msg.method === "session/new") {
    if (process.env.EARLY_COMMAND) commands();
    return reply({ sessionId: "agy-session-1", modes: {} });
  }
  if (msg.method === "session/set_mode" && process.env.EXPIRE_MODE && !root.includes("/accounts/")) {
    return say({id:msg.id,error:{code:-32000,message:"invalid_grant"}});
  }
  if (msg.method === "session/load") {
    if (process.env.MISSING_SESSION) return say({id:msg.id,error:{code:-32002,message:"Session not found"}});
    chunk(msg.params.sessionId, "replayed history");
    return reply({ modes: {} });
  }
  if (msg.method === "session/prompt" && JSON.stringify(msg.params.prompt).includes("context-limit")) {
    return say({ id: msg.id, error: { code: -32603, message: "Context window token limit exceeded" } });
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const text = JSON.stringify(msg.params.prompt);
    if (text.includes("context-read")) {
      update({ sessionUpdate: "usage_update", used: 15713, size: 1048576 });
      if (!process.env.EARLY_COMMAND) commands();
    }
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
  calls: (method: string) => Promise<Array<{ params: any; home: string; mark?: string; accountDir?: string; limit?: string; args: string[] }>>;
}

async function start(options: { env?: Record<string, string>; importId?: string; managed?: boolean } = {}): Promise<Harness> {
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
  const host = join(dir, "host");
  if (options.managed) {
    await mkdir(join(host, ".gemini/antigravity-cli"), { recursive: true });
    await writeFile(join(host, ".gemini/antigravity-cli/example"), "main@example.com");
    await mkdir(join(host, ".gemini/config/skills"), { recursive: true });
    await writeFile(join(host, ".gemini/config/GEMINI.md"), "global rules");
    await mkdir(join(host, ".gemini/config/rules"));
    await writeFile(join(host, ".gemini/config/rules/more.md"), "more rules");
    await writeFile(join(host, ".gemini/config/mcp_config.json"), JSON.stringify({
      mcpServers: { safe: {command: "tool", env: {API_KEY: "private-example", LANG: "en"}} },
    }));
  }
  const daemon = await startDaemon({
    accountRoots: { homeDir: host },
    homeDir,
    autoDiscoverDefaultAccounts: options.managed ?? false,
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

async function addBackup({ daemon }: Harness) {
  const session = await daemon.startAccountOnboarding({ provider: "antigravity", label: "Backup" });
  expect(session.mode).toBe("manual_code");
  expect(session.signInCommand).toBeNull();
  const auth = () => daemon.getAccountOnboardingSession(session.sessionId)!;
  await vi.waitFor(() => expect(auth().authUrl).toContain("accounts.google.com"), { timeout: 4000 });
  await daemon.submitAccountOnboardingInput(session.sessionId, "example-code");
  await vi.waitFor(() => expect(auth().status).toBe("succeeded"), { timeout: 4000 });
  return session.accountId;
}

describe("Antigravity chat turns", () => {
  it.each(["early", "late"])("handles %s command discovery and keeps the window across efforts", async order => {
    const h = await start({ env: order === "early" ? { EARLY_COMMAND: "1" } : {} });
    const session = await createChat(h);
    await send(h, session, { prompt: "context-read", model: "gemini-4-neon-low" });
    const usage = (await waitFor(h, session, finished)).contextUsage!;
    expect(usage).toMatchObject({ compact: true, used: 15713, window: 1048576 });
    const saved = await api(h, "PATCH", `/api/chat/sessions/${session}`, {
      contextChange: { id: usage.id, value: 400000 },
    });
    expect(saved.status).toBe(200);
    await send(h, session, { prompt: "context-read", model: "gemini-4-neon-high" });
    expect((await waitFor(h, session, finished)).contextUsage?.window).toBe(400000);
    expect((await h.calls("session/prompt")).at(-1)?.limit).toBe("400000");
  });
  it("keeps the account HOME for agy commands but runs chat tools in the user's HOME", async () => {
    const h = await start({ managed: true });
    const id = await addBackup(h);
    const home = await realpath(join(h.homeDir, "accounts", "antigravity", id));
    const [login] = await h.calls("login");
    expect(login?.home).toBe(home);
    expect(login?.params.root).toBe(join(home, ".gemini"));
    await h.daemon.reorderProviderAccounts("antigravity", [id, "default-antigravity"]);
    const session = await createChat(h);
    await send(h, session, { prompt: "hi", model: "gemini-4-neon-low" });
    expect((await waitFor(h, session, finished)).nativeAccountId).toBe(id);
    expect((await h.calls("models")).some((call) => call.home === home)).toBe(true);
    // Tools inherit this HOME, so files such as ~/.config and ~/Documents are the user's own.
    const [turn] = await h.calls("session/prompt");
    expect(turn?.home).toBe(join(h.dir, "host"));
    expect(turn?.accountDir).toBe(home);
    // The sign-in still comes from the account's own folder.
    expect(turn?.args).toEqual(expect.arrayContaining(["--no-server", "--gemini-dir", join(home, ".gemini")]));
    // Naming has no --gemini-dir, so HOME keeps it on the same account.
    await vi.waitFor(async () => expect((await h.calls("naming"))[0]?.home).toBe(home));
    await h.daemon.removeProviderAccount("antigravity", id);
    expect((await h.calls("logout"))[0]?.home).toBe(home);
  }, 15000);

  it.each(["quota", "expired"])("switches accounts after %s without loading another account's native session", async (reason) => {
    const h = await start({ managed: true, env: reason === "expired" ? { EXPIRE_MAIN: "1" } : {} });
    const pool = () => h.daemon.getAccountsState().providers.antigravity;
    expect(pool().accounts[0]?.accountHint).toBe("main@example.com");
    expect(h.daemon.getAccountsState().providers.gemini.accounts).toHaveLength(0);
    const id = await addBackup(h);
    expect(pool().accounts[1]?.accountHint).toBe("backup@example.com");
    const session = await createChat(h);
    await send(h, session, { prompt: reason === "quota" ? "partial-quota" : "hi", model: "gemini-4-neon", reasoningEffort: "low" });
    const result = await waitFor(h, session, finished);
    expect(result.status).toBe("idle");
    expect(result.nativeAccountId).toBe(id);
    expect(result.accountSwitches?.[0]).toMatchObject({
      toAccountId: id,
      continuityMode: "context_handoff",
      reason: reason === "quota" ? "quota_exhausted" : "auth_expired",
    });
    expect(pool().accounts[0]?.status).toBe(reason === "quota" ? "cooldown" : "reauth_required");
    const prompt = (await h.calls("session/prompt")).at(-1)!;
    const dir = await realpath(join(h.homeDir, "accounts", "antigravity", id, ".gemini"));
    expect(prompt.args).toContain(dir);
    expect((await h.calls("models")).some(c => c.params.root === dir)).toBe(true);
    expect((await h.calls("session/set_model")).at(-1)?.params.modelId).toBe("gemini-4-neon-low");
    expect(JSON.stringify(prompt.params)).toContain("Account Handoff Context");
    if (reason === "quota") expect(JSON.stringify(prompt.params)).toContain("Half done.");
    expect(await h.calls("session/load")).toHaveLength(0);
    expect(await readFile(join(dir, "config/GEMINI.md"), "utf8")).toBe("global rules");
    expect(await readFile(join(dir, "config/rules/more.md"), "utf8")).toBe("more rules");
    const shared = await readFile(join(dir, "config/mcp_config.json"), "utf8");
    expect(shared).toContain("tool");
    expect(shared).not.toContain("private-example");
    const removed = await h.daemon.removeProviderAccount("antigravity", id);
    expect(removed.logoutAttempted).toBe(true);
    expect(removed.logoutError).toBeUndefined();
    expect((await h.calls("logout"))[0]?.args).toContain(dir);
    await expect(readFile(join(dir, "antigravity-cli/example"))).rejects.toMatchObject({code:"ENOENT"});
    expect(await readFile(join(h.dir, "host/.gemini/antigravity-cli/example"),"utf8")).toBe("main@example.com");
  }, 15000);

  it("continues partial output when the original account recovers during a switch", async () => {
    const h = await start({ managed: true, env: { FAIL_BACKUP: "1" } });
    await addBackup(h);
    const session = await createChat(h);
    await send(h, session, { prompt: "partial-quota" });
    await vi.waitFor(async () => {
      expect(await h.calls("session/new")).toHaveLength(2);
    }, { timeout: 5000 });
    await h.daemon.resetAccountCooldown("antigravity", "default-antigravity");
    await writeFile(join(h.dir, "calls.jsonl.recovered"), "");
    expect((await waitFor(h, session, finished)).status).toBe("idle");
    expect(JSON.stringify((await h.calls("session/prompt")).at(-1)?.params)).toContain("Continue fulfilling");
    expect(await h.calls("session/load")).toHaveLength(1);
  }, 15000);

  it.each([true, false])("restores chat context if a native session is missing (managed=%s)", async (managed) => {
    const h = await start({ managed, env: { MISSING_SESSION: "1" } });
    const session = await createChat(h);
    await send(h, session, { prompt: "preserve-this-history" });
    await waitFor(h, session, finished);
    await send(h, session, { prompt: "continue" });
    await waitFor(h, session, finished);
    expect(JSON.stringify((await h.calls("session/prompt")).at(-1)?.params)).toContain("preserve-this-history");
  });

  it("uses an available managed account for the catalog when default login expires", async () => {
    const h = await start({ managed: true, env: { NO_MAIN_MODELS: "1" } });
    await addBackup(h);
    const catalog = await h.daemon.getProviderCatalog("antigravity", { refresh: true });
    expect(catalog.models[0]?.id).toBe("gemini-4-neon");
  });

  it("lists models during cooldown without resuming the waiting turn", async () => {
    const h = await start({ managed: true, env: { NO_MAIN_MODELS: "1" } });
    const backup = await addBackup(h);
    await h.daemon.removeProviderAccount("antigravity", "default-antigravity");
    const session = await createChat(h);
    await send(h, session, { prompt: "quota-long" });
    expect((await waitFor(h, session, waiting)).quotaWait?.targetAccountId).toBe(backup);
    const catalog = await h.daemon.getProviderCatalog("antigravity", { refresh: true });
    expect(catalog.models[0]?.id).toBe("gemini-4-neon");
    expect(await h.calls("session/prompt")).toHaveLength(1);
    await h.daemon.resetAccountCooldown("antigravity", backup);
    await waitFor(h, session, finished);
  }, 15000);

  it("fails over on an expired sign-in while setting the mode", async () => {
    const h = await start({ managed: true, env: { EXPIRE_MODE: "1" } });
    const backup = await addBackup(h);
    const session = await createChat(h);
    await send(h, session, { prompt: "hi" });
    expect((await waitFor(h, session, finished)).nativeAccountId).toBe(backup);
    expect(await h.calls("session/prompt")).toHaveLength(1);
  });

  it("respects disabled waiting even without managed accounts", async () => {
    const h = await start();
    await h.daemon.updateProviderAccountPolicy("antigravity", { waitOnAllExhaustedEnabled: false });
    const session = await createChat(h);
    await send(h, session, { prompt: "quota-long" });
    const state = await waitFor(h, session, s => waiting(s) || finished(s));
    expect(state.status).toBe("error");
    expect(state.error).toMatch(/quota/i);
  });

  it("stops before prompting a backup with a missing effort", async () => {
    const h = await start({ managed: true, env: { LOW_ONLY: "1" } });
    await addBackup(h);
    const session = await createChat(h);
    await send(h, session, { prompt: "quota-long", model: "gemini-4-neon-high" });
    const state = await waitFor(h, session, finished);
    expect(state.error).toContain("gemini-4-neon-high is not available");
    expect(await h.calls("session/prompt")).toHaveLength(1);
  });

  it("never runs an unlinked default login", async () => {
    const h = await start({ managed: true });
    await h.daemon.removeProviderAccount("antigravity", "default-antigravity");
    const session = await createChat(h);
    await send(h, session, { prompt: "hi" });
    expect((await waitFor(h, session, finished)).error).toContain("Connect an Antigravity account");
  });

  it("waits on the managed account and resumes when its cooldown clears", async () => {
    const h = await start({ managed: true });
    const session = await createChat(h);
    await send(h, session, { prompt: "quota-long" });
    const state = await waitFor(h, session, waiting);
    expect(state.quotaWait?.targetAccountId).toBe("default-antigravity");
    await h.daemon.resetAccountCooldown("antigravity", "default-antigravity");
    expect(reply(await waitFor(h, session, finished))).toBe("done");
  });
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

  it("folds a steer into the quota retry and leaves later queue items for completion", async () => {
    const h = await start();
    const id = await createChat(h);
    const path = `/api/chat/sessions/${id}`;
    await send(h, id, { prompt: "quota-long" });
    await waitFor(h, id, waiting);
    await send(h, id, { prompt: "first", behavior: "queue" });
    await send(h, id, { prompt: "change direction", behavior: "steer" });
    await send(h, id, { prompt: "later", behavior: "queue" });
    expect(await h.calls("session/prompt")).toHaveLength(1);
    await api(h, "POST", path + "/retry-quota");
    await vi.waitFor(async () => expect(await h.calls("session/prompt")).toHaveLength(3), { timeout: 6000 });
    const [, retry, last] = await h.calls("session/prompt");
    expect(JSON.stringify(retry?.params.prompt)).toMatch(/quota-long.*first.*change direction/);
    expect(JSON.stringify(retry?.params.prompt)).not.toContain("later");
    expect(JSON.stringify(last?.params.prompt)).toContain("later");
  }, 12000);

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

it("keeps the selected account and model when moving through the chat API", async () => {
  const h = await start({ managed: true, env: { MISSING_SESSION: "1" } });
  const account = await addBackup(h);
  await h.daemon.reorderProviderAccounts("antigravity", [account, "default-antigravity"]);
  const id = await createChat(h);
  await send(h, id, { prompt: "first", model: "gemini-4-neon-low", mode: "ask" });
  const first = await waitFor(h, id, finished);
  expect(first.nativeAccountId).toBe(account);
  const cwd = join(h.dir, "second");
  await mkdir(cwd);
  const target = await api(h, "POST", "/api/workspaces", { cwd });
  const path = `/api/chat/sessions/${id}/move`;
  const body = { projectId: target.body.workspace.id, revision: first.revision };
  expect((await api(h, "POST", path, { ...body, cwd: h.dir })).status).toBe(400);
  expect((await api(h, "POST", path, { ...body, projectId: "missing" })).status).toBe(404);
  const result = await api(h, "POST", path, body);
  expect(result.status).toBe(200);
  expect(result.body.session).toMatchObject({
    nativeAccountId: account, nativeId: first.nativeId, model: first.model, mode: "ask", cwd: target.body.workspace.cwd,
  });
  expect((await api(h, "POST", path, body)).status).toBe(409);
  await send(h, id, { prompt: "continue" });
  const last = await waitFor(h, id, finished);
  expect(last.status).toBe("idle");
  expect(last.nativeAccountId).toBe(account);
  for (const method of ["session/load", "session/new"]) {
    expect((await h.calls(method)).at(-1)?.params.cwd).toBe(target.body.workspace.cwd);
  }
  expect(JSON.stringify((await h.calls("session/prompt")).at(-1)?.params)).toContain("first");
}, 15000);
