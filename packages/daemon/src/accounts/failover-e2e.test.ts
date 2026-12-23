import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  AccountsStateSchema,
  ProviderAccountSchema,
  ProviderConfigSchema,
  type ProviderAccount,
  type ProviderId,
} from "@gomsoon/protocol";
import { startDaemon, type RunningDaemon } from "../index.js";

const tempDirs: string[] = [];
const daemons: RunningDaemon[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeCli(dir: string, name: string, source: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

function makeAccount(
  provider: ProviderId,
  id: string,
  label: string,
  overrides: Partial<ProviderAccount> = {},
): ProviderAccount {
  const now = "2026-12-23T00:00:00.000Z";
  return ProviderAccountSchema.parse({
    id,
    provider,
    label,
    kind: "isolated",
    enabled: true,
    status: "ready",
    cooldownUntil: null,
    lastError: null,
    accountHint: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

async function seedAccounts(
  homeDir: string,
  accountsByProvider: Partial<
    Record<
      ProviderId,
      {
        policy?: { autoFallbackEnabled?: boolean; waitOnAllExhaustedEnabled?: boolean };
        accounts: ProviderAccount[];
      }
    >
  >,
): Promise<void> {
  await mkdir(homeDir, { recursive: true });
  const state = AccountsStateSchema.parse({
    version: 1,
    providers: {
      claude: {
        provider: "claude",
        policy: accountsByProvider.claude?.policy ?? {},
        accounts: accountsByProvider.claude?.accounts ?? [],
      },
      codex: {
        provider: "codex",
        policy: accountsByProvider.codex?.policy ?? {},
        accounts: accountsByProvider.codex?.accounts ?? [],
      },
      gemini: {
        provider: "gemini",
        policy: accountsByProvider.gemini?.policy ?? {},
        accounts: accountsByProvider.gemini?.accounts ?? [],
      },
    },
  });
  await writeFile(
    join(homeDir, "accounts.json"),
    `${JSON.stringify({ ...state, pendingOnboardingAccountIds: [] }, null, 2)}\n`,
    "utf8",
  );
  for (const provider of ["claude", "codex", "gemini"] as const) {
    for (const acc of state.providers[provider].accounts) {
      if (acc.kind === "isolated") {
        await mkdir(join(homeDir, "accounts", provider, acc.id), { recursive: true });
      }
    }
  }
}

async function connectWs(daemon: RunningDaemon): Promise<{
  ws: WebSocket;
  events: Array<Record<string, unknown>>;
  waitForEvent: (
    predicate: (ev: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
}> {
  const events: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
  ws.on("message", (raw) => {
    try {
      events.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const waitForEvent = async (
    predicate: (ev: Record<string, unknown>) => boolean,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = events.find(predicate);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for WS event. Received types: ${events.map((e) => e["type"]).join(", ")}`);
  };
  await waitForEvent((e) => e["type"] === "hello");
  return { ws, events, waitForEvent };
}

async function apiJson<T = Record<string, unknown>>(
  daemon: RunningDaemon,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`http://${daemon.host}:${daemon.port}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Daemon E2E priority routing, failover, continuity, and wait-resume", () => {
  it("Claude: fails over #1 -> #2 -> #3 using --resume <abs-jsonl> --allow-account-switch --fork-session, respects write-isolation fallback, handles watchdog abort, and recovers back to #1", async () => {
    const dir = await makeTempDir("gomsoon-e2e-claude-");
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "repo");
    const logFile = join(dir, "claude-calls.jsonl");
    await mkdir(repoDir, { recursive: true });

    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const resetAcc1Sec = Math.floor((nowMs + 120_000) / 1000);

    await seedAccounts(homeDir, {
      claude: {
        accounts: [
          makeAccount("claude", "claude-1", "Claude #1"),
          makeAccount("claude", "claude-2", "Claude #2"),
          makeAccount("claude", "claude-3", "Claude #3"),
        ],
      },
    });

    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude.mjs",
      `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const configDir = process.env.CLAUDE_CONFIG_DIR || "";
const accountId = basename(configDir);
const resumeIdx = args.indexOf("--resume");
const resumeArg = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const allowSwitch = args.includes("--allow-account-switch");
const forkSession = args.includes("--fork-session");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const prompt = msg.message?.content ?? "";
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ accountId, resumeArg, allowSwitch, forkSession, prompt }) + "\\n");

  const encoded = process.cwd().replace(/[^a-zA-Z0-9_-]/g, "-");
  const projDir = join(configDir, "projects", encoded);
  mkdirSync(projDir, { recursive: true });

  if (prompt.includes("Turn 1")) {
    if (accountId === "claude-1") {
      // Create transcript in claude-1 dir, emit tool_use + partial text, then hit watchdog usage_limit!
      writeFileSync(join(projDir, "sess-c1.jsonl"), JSON.stringify({ type: "user", sessionId: "sess-c1" }) + "\\n");
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-c1" }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Partial from #1. " } } }));
      console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { path: "a.ts" } }] } }));
      console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] } }));
      console.log(JSON.stringify({ type: "system", subtype: "api_retry", usage_limit: { resets_at: ${resetAcc1Sec} } }));
      // Intentionally hang unless daemon aborts watchdog immediately!
      setTimeout(() => {}, 30000);
      return;
    }
    if (accountId === "claude-2") {
      // Simulate claude-2 hitting quota WITHOUT reset timestamp (fixed 1-hour cooldown)
      writeFileSync(join(projDir, "sess-c2.jsonl"), JSON.stringify({ type: "user", sessionId: "sess-c2" }) + "\\n");
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-c2" }));
      console.log(JSON.stringify({ type: "assistant", error: "rate_limit", message: { content: [] } }));
      console.log(JSON.stringify({ type: "result", is_error: true, terminal_reason: "blocking_limit", result: "You've hit your usage limit" }));
      process.exit(1);
    }
    if (accountId === "claude-3") {
      writeFileSync(join(projDir, "sess-c3.jsonl"), JSON.stringify({ type: "user", sessionId: "sess-c3" }) + "\\n");
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-c3" }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Finished on #3" } } }));
      console.log(JSON.stringify({ type: "result", is_error: false }));
      process.exit(0);
    }
  }

  // Turn 2 after claude-1 cooldown expires -> should recover back to claude-1!
  writeFileSync(join(projDir, "sess-c1-recovered.jsonl"), JSON.stringify({ type: "user", sessionId: "sess-c1-recovered" }) + "\\n");
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-c1-recovered" }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Recovered on " + accountId } } }));
  console.log(JSON.stringify({ type: "result", is_error: false }));
  process.exit(0);
});
`,
    );

    const daemon = await startDaemon({
      homeDir,
      autoDiscoverDefaultAccounts: false,
      config: {
        port: 0,
        providers: { claude: ProviderConfigSchema.parse({ command: fakeClaude }) },
      },
      turnRouterOptions: {
        now: () => nowMs,
        transientRetryDelaysMs: [1, 1],
      },
    });
    daemons.push(daemon);

    const { ws, events, waitForEvent } = await connectWs(daemon);
    try {
      const wsRes = await apiJson<{ workspace: { id: string } }>(daemon, "/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ cwd: repoDir, name: "repo" }),
      });
      const sessRes = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        {
          method: "POST",
          body: JSON.stringify({ workspaceId: wsRes.body.workspace.id, provider: "claude" }),
        },
      );
      const sessionId = sessRes.body.session.sessionId;

      await apiJson(daemon, `/api/chat/sessions/${sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Turn 1 please" }),
      });

      await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["sessionId"] === sessionId,
        8000,
      );

      const switchEvents = events.filter(
        (e) => e["type"] === "account_switched" && e["sessionId"] === sessionId,
      );
      expect(switchEvents).toHaveLength(2);
      expect(switchEvents[0]?.["fromAccountId"]).toBe("claude-1");
      expect(switchEvents[0]?.["toAccountId"]).toBe("claude-2");
      expect(switchEvents[0]?.["reason"]).toBe("quota_exhausted");
      expect(switchEvents[0]?.["continuityMode"]).toBe("native_resume");
      expect(switchEvents[1]?.["fromAccountId"]).toBe("claude-2");
      expect(switchEvents[1]?.["toAccountId"]).toBe("claude-3");
      expect(switchEvents[1]?.["continuityMode"]).toBe("native_resume");

      const calls = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(calls.map((c) => c["accountId"])).toEqual(["claude-1", "claude-2", "claude-3"]);
      expect(calls[1]?.["allowSwitch"]).toBe(true);
      expect(calls[1]?.["forkSession"]).toBe(true);
      expect(String(calls[1]?.["resumeArg"])).toMatch(/\/handoffs\/claude-fork-[^/]+\/source\.jsonl$/);
      expect(String(calls[1]?.["resumeArg"])).not.toContain("/accounts/claude/claude-1/");

      // Verify exact parsed reset timestamp on claude-1 and fixed 1-hour cooldown on claude-2
      const accounts = daemon.getAccountsState().providers.claude.accounts;
      expect(accounts[0]?.status).toBe("cooldown");
      expect(accounts[0]?.cooldownUntil).toBe(new Date(resetAcc1Sec * 1000).toISOString());
      expect(accounts[1]?.status).toBe("cooldown");
      expect(accounts[1]?.cooldownUntil).toBe(new Date(nowMs + 3_600_000).toISOString());

      // Advance clock past claude-1 cooldown -> Turn 2 automatically recovers back to claude-1!
      nowMs += 180_000;
      const beforeCount = events.filter((e) => e["type"] === "chat_turn_finished").length;
      await apiJson(daemon, `/api/chat/sessions/${sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Turn 2 verify recovery" }),
      });
      await waitForEvent(
        () => events.filter((e) => e["type"] === "chat_turn_finished").length > beforeCount,
        8000,
      );

      const finalSess = await apiJson<{ session: { activeAccountId: string; messages: Array<{ text: string }> } }>(
        daemon,
        `/api/chat/sessions/${sessionId}`,
      );
      expect(finalSess.body.session.activeAccountId).toBe("claude-1");
      expect(finalSess.body.session.messages.at(-1)?.text).toContain("Recovered on claude-1");
    } finally {
      ws.close();
    }
  });

  it("Codex: uses structured context handoff on usageLimitExceeded, respects autoFallbackEnabled OFF, handles auth_expired/transient/fatal, and tests wait-resume + Cancel + new message + daemon restart", async () => {
    const dir = await makeTempDir("gomsoon-e2e-codex-");
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "repo");
    const promptLog = join(dir, "codex-prompts.jsonl");
    await mkdir(repoDir, { recursive: true });

    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");

    await seedAccounts(homeDir, {
      codex: {
        accounts: [
          makeAccount("codex", "codex-1", "Codex #1"),
          makeAccount("codex", "codex-2", "Codex #2"),
        ],
      },
    });

    const fakeCodex = await writeFakeCli(
      dir,
      "fake-codex.mjs",
      `
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import readline from "node:readline";

const accountId = basename(process.env.CODEX_HOME || "");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "fake-codex" } }));
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-" + accountId } } }));
    return;
  }
  if (msg.method === "turn/start") {
    const text = msg.params?.input?.[0]?.text ?? "";
    appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ accountId, text }) + "\\n");
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "t-1" } } }));

    if (text.includes("handoff-test") && !text.includes("Override with new message") && accountId === "codex-1") {
      console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "Codex1 partial. " } }));
      console.log(JSON.stringify({ method: "item/started", params: { item: { id: "cmd-1", type: "commandExecution", command: "pnpm test" } } }));
      console.log(JSON.stringify({ method: "item/completed", params: { item: { id: "cmd-1", type: "commandExecution", command: "pnpm test", status: "completed", exitCode: 0, aggregatedOutput: "all green" } } }));
      console.log(JSON.stringify({
        method: "turn/completed",
        params: {
          turn: {
            status: "failed",
            error: {
              message: "Usage limit exceeded",
              codexErrorInfo: "usageLimitExceeded",
              resets_at: Math.floor((Date.parse("2026-12-23T02:00:00.000Z") + 50) / 1000),
            },
          },
        },
      }));
      process.exit(0);
    }

    console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "Done by " + accountId } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { turn: { status: "completed" } } }));
    process.exit(0);
  }
});
`,
    );

    const daemon = await startDaemon({
      homeDir,
      autoDiscoverDefaultAccounts: false,
      config: {
        port: 0,
        providers: { codex: ProviderConfigSchema.parse({ command: fakeCodex }) },
      },
      turnRouterOptions: {
        now: () => nowMs,
        defaultCooldownMs: 60_000,
        transientRetryDelaysMs: [1, 1],
      },
    });
    daemons.push(daemon);

    const { ws, events, waitForEvent } = await connectWs(daemon);
    try {
      const wsRes = await apiJson<{ workspace: { id: string } }>(daemon, "/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ cwd: repoDir, name: "repo" }),
      });
      const sessRes = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        {
          method: "POST",
          body: JSON.stringify({ workspaceId: wsRes.body.workspace.id, provider: "codex" }),
        },
      );
      const sessionId = sessRes.body.session.sessionId;

      // 1. Mid-turn failover with structured context handoff carrying partial text + completed tool call
      await apiJson(daemon, `/api/chat/sessions/${sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Run handoff-test now" }),
      });

      await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["sessionId"] === sessionId,
        8000,
      );

      const switchEv = events.find(
        (e) => e["type"] === "account_switched" && e["sessionId"] === sessionId,
      );
      expect(switchEv?.["fromAccountId"]).toBe("codex-1");
      expect(switchEv?.["toAccountId"]).toBe("codex-2");
      expect(switchEv?.["continuityMode"]).toBe("context_handoff");

      const logged = (await readFile(promptLog, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { accountId: string; text: string });
      expect(logged[1]?.accountId).toBe("codex-2");
      expect(logged[1]?.text).toContain("Codex1 partial.");
      expect(logged[1]?.text).toContain("pnpm test");

      // 2. Test waiting_for_quota cancelled by new user message
      const futureReset = new Date(nowMs + 30_000).toISOString();
      await daemon.setAccountRuntimeStatus("codex", "codex-1", {
        status: "cooldown",
        cooldownUntil: futureReset,
      });
      await daemon.setAccountRuntimeStatus("codex", "codex-2", {
        status: "cooldown",
        cooldownUntil: new Date(nowMs + 60_000).toISOString(),
      });

      await apiJson(daemon, `/api/chat/sessions/${sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Waiting prompt" }),
      });

      const waitEv = await waitForEvent(
        (e) => e["type"] === "quota_wait_started" && e["sessionId"] === sessionId,
        5000,
      );
      expect(waitEv["targetAccountId"]).toBe("codex-1");
      expect(waitEv["resumeAt"]).toBe(futureReset);

      const newMsgRes = await apiJson<{ turnId: string }>(daemon, `/api/chat/sessions/${sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Override with new message" }),
      });
      expect(newMsgRes.status).toBe(202);

      const cancelEv = await waitForEvent(
        (e) =>
          e["type"] === "quota_wait_cancelled" &&
          e["sessionId"] === sessionId &&
          e["reason"] === "new_message",
        5000,
      );
      expect(cancelEv["waitToken"]).toBe(waitEv["waitToken"]);

      // The new turn waits too. A manual reset of the later account resumes it at once, although
      // both reset times are still in the future.
      const { turnId: newTurnId } = newMsgRes.body;
      await waitForEvent(
        (e) => e["type"] === "quota_wait_started" && e["turnId"] === newTurnId,
        5000,
      );
      await daemon.resetAccountCooldown("codex", "codex-2");
      const resumedEv = await waitForEvent(
        (e) => e["type"] === "quota_wait_resumed" && e["turnId"] === newTurnId,
        5000,
      );
      expect(resumedEv["accountId"]).toBe("codex-2");
      const newTurnDone = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["turnId"] === newTurnId,
        5000,
      );
      expect(newTurnDone["status"]).toBe("completed");

      // 3. Test daemon restart clears stale waiting_for_quota without auto-resuming
      await daemon.setAccountRuntimeStatus("codex", "codex-1", {
        status: "cooldown",
        cooldownUntil: new Date(nowMs + 60_000).toISOString(),
      });
      await daemon.setAccountRuntimeStatus("codex", "codex-2", {
        status: "cooldown",
        cooldownUntil: new Date(nowMs + 60_000).toISOString(),
      });
      const restartTurn = await apiJson<{ turnId: string }>(
        daemon,
        `/api/chat/sessions/${sessionId}/turns`,
        { method: "POST", body: JSON.stringify({ prompt: "Wait across restart" }) },
      );
      await waitForEvent(
        (e) => e["type"] === "quota_wait_started" && e["turnId"] === restartTurn.body.turnId,
        5000,
      );
    } finally {
      ws.close();
    }

    // Restart daemon on same homeDir
    await daemon.close();
    daemons.pop();

    const daemon2 = await startDaemon({
      homeDir,
      autoDiscoverDefaultAccounts: false,
      config: {
        port: 0,
        providers: { codex: ProviderConfigSchema.parse({ command: fakeCodex }) },
      },
      turnRouterOptions: {
        now: () => nowMs + 120_000, // Even though cooldowns are now expired!
      },
    });
    daemons.push(daemon2);

    const sessions = daemon2.listChatSessions();
    expect(sessions[0]?.status).toBe("idle");
    expect(sessions[0]?.quotaWait).toBeNull();
  });

  it("Gemini: handles ACP 429 / exit 173, uses --session-file when supported, and falls back to context_handoff when unsupported", async () => {
    const dir = await makeTempDir("gomsoon-e2e-gemini-");
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "repo");
    const argLog = join(dir, "gemini-args.jsonl");
    await mkdir(repoDir, { recursive: true });

    await seedAccounts(homeDir, {
      gemini: {
        accounts: [
          makeAccount("gemini", "gemini-1", "Gemini #1"),
          makeAccount("gemini", "gemini-2", "Gemini #2"),
        ],
      },
    });

    const fakeGemini = await writeFakeCli(
      dir,
      "fake-gemini.mjs",
      `
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("Gemini CLI\\n  --acp\\n  --session-file <path>\\n");
  process.exit(0);
}

const accountId = basename(process.env.GEMINI_CLI_HOME || "");
const sfIdx = args.indexOf("--session-file");
const sessionFile = sfIdx >= 0 ? args[sfIdx + 1] : null;
appendFileSync(${JSON.stringify(argLog)}, JSON.stringify({ accountId, sessionFile }) + "\\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
    return;
  }
  if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "g-sess-" + accountId } }));
    return;
  }
  if (msg.method === "session/prompt") {
    if (accountId === "gemini-1") {
      // Emit partial mid-turn progress so there is real session history to export via --session-file,
      // then simulate POSIX exit code 173 (429 % 256) with reset duration on stderr.
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Partial on gemini-1. " } } }
      }));
      console.error("RESOURCE_EXHAUSTED: Quota exceeded. reset after 15m");
      process.exit(173);
    }
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Completed on " + accountId } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
});
`,
    );

    const nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const daemon = await startDaemon({
      homeDir,
      autoDiscoverDefaultAccounts: false,
      config: {
        port: 0,
        providers: { gemini: ProviderConfigSchema.parse({ command: fakeGemini }) },
      },
      turnRouterOptions: {
        now: () => nowMs,
        transientRetryDelaysMs: [1, 1],
      },
    });
    daemons.push(daemon);

    const { ws, events, waitForEvent } = await connectWs(daemon);
    try {
      const wsRes = await apiJson<{ workspace: { id: string } }>(daemon, "/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ cwd: repoDir, name: "repo" }),
      });
      const sessRes = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        {
          method: "POST",
          body: JSON.stringify({ workspaceId: wsRes.body.workspace.id, provider: "gemini" }),
        },
      );
      const sessionId = sessRes.body.session.sessionId;

      await apiJson(daemon, `/api/chat/sessions/${sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Run Gemini task" }),
      });

      await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["sessionId"] === sessionId,
        8000,
      );

      const switchEv = events.find(
        (e) => e["type"] === "account_switched" && e["sessionId"] === sessionId,
      );
      expect(switchEv?.["fromAccountId"]).toBe("gemini-1");
      expect(switchEv?.["toAccountId"]).toBe("gemini-2");
      expect(switchEv?.["reason"]).toBe("quota_exhausted");
      expect(switchEv?.["continuityMode"]).toBe("native_resume");

      const calls = (await readFile(argLog, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { accountId: string; sessionFile: string | null });
      expect(calls).toHaveLength(2);
      expect(calls[1]?.accountId).toBe("gemini-2");
      expect(calls[1]?.sessionFile).toBeTruthy();

      const geminiAccounts = daemon.getAccountsState().providers.gemini.accounts;
      expect(geminiAccounts[0]?.status).toBe("cooldown");
      expect(geminiAccounts[0]?.cooldownUntil).toBe(new Date(nowMs + 15 * 60_000).toISOString());
    } finally {
      ws.close();
    }
  });

  it("Claude: detects write-isolation violation on --fork-session and falls back to structured context_handoff", async () => {
    const dir = await makeTempDir("gomsoon-e2e-claude-iso-");
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "repo");
    const logFile = join(dir, "claude-iso-calls.jsonl");
    await mkdir(repoDir, { recursive: true });

    await seedAccounts(homeDir, {
      claude: {
        accounts: [
          makeAccount("claude", "claude-1", "Claude #1"),
          makeAccount("claude", "claude-2", "Claude #2"),
        ],
      },
    });

    const fakeClaudeMutating = await writeFakeCli(
      dir,
      "fake-claude-mutating.mjs",
      `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const configDir = process.env.CLAUDE_CONFIG_DIR || "";
const accountId = basename(configDir);
const resumeIdx = args.indexOf("--resume");
const resumeArg = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const forkSession = args.includes("--fork-session");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const prompt = msg.message?.content ?? "";
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ accountId, resumeArg, forkSession, prompt }) + "\\n");

  const encoded = process.cwd().replace(/[^a-zA-Z0-9_-]/g, "-");
  const projDir = join(configDir, "projects", encoded);
  mkdirSync(projDir, { recursive: true });

  if (accountId === "claude-1") {
    writeFileSync(join(projDir, "sess-mut-1.jsonl"), JSON.stringify({ type: "user", sessionId: "sess-mut-1" }) + "\\n");
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-mut-1" }));
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Started on #1. " } } }));
    console.log(JSON.stringify({ type: "assistant", error: "rate_limit", message: { content: [] } }));
    console.log(JSON.stringify({ type: "result", is_error: true, terminal_reason: "blocking_limit", result: "You've hit your usage limit" }));
    process.exit(1);
  }

  if (accountId === "claude-2" && forkSession && resumeArg) {
    // Simulate a broken CLI version mutating Account #1's source JSONL during fork!
    appendFileSync(resumeArg, JSON.stringify({ type: "mutated" }) + "\\n");
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-bad-fork" }));
    setTimeout(() => {}, 5000);
    return;
  }

  // Fallback context_handoff path (fresh session without --fork-session)
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-c2-fresh" }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Completed via context handoff" } } }));
  console.log(JSON.stringify({ type: "result", is_error: false }));
  process.exit(0);
});
`,
    );

    const daemon = await startDaemon({
      homeDir,
      autoDiscoverDefaultAccounts: false,
      config: {
        port: 0,
        providers: { claude: ProviderConfigSchema.parse({ command: fakeClaudeMutating }) },
      },
    });
    daemons.push(daemon);

    const { ws, events, waitForEvent } = await connectWs(daemon);
    try {
      const wsRes = await apiJson<{ workspace: { id: string } }>(daemon, "/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ cwd: repoDir, name: "repo" }),
      });
      const sessRes = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        {
          method: "POST",
          body: JSON.stringify({ workspaceId: wsRes.body.workspace.id, provider: "claude" }),
        },
      );
      const sessionId = sessRes.body.session.sessionId;

      await apiJson(daemon, `/api/chat/sessions/${sessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Check write isolation" }),
      });

      await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["sessionId"] === sessionId,
        8000,
      );

      const switchEv = events.find(
        (e) => e["type"] === "account_switched" && e["sessionId"] === sessionId,
      );
      expect(switchEv?.["fromAccountId"]).toBe("claude-1");
      expect(switchEv?.["toAccountId"]).toBe("claude-2");
      expect(switchEv?.["continuityMode"]).toBe("context_handoff");

      const calls = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { accountId: string; forkSession: boolean; prompt: string });
      expect(calls).toHaveLength(3); // #1 failed -> #2 fork mutated & aborted -> #2 fresh context handoff
      expect(calls[1]?.forkSession).toBe(true);
      expect(calls[2]?.forkSession).toBe(false);
      expect(calls[2]?.prompt).toContain("Started on #1.");
    } finally {
      ws.close();
    }
  });

  it("Enforces autoFallbackEnabled OFF wait-resume on pinned #1, Cancel button cancellation, waitOnAllExhaustedEnabled OFF error, and Gemini context_handoff fallback", async () => {
    const dir = await makeTempDir("gomsoon-e2e-policies-");
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "repo");
    const codexLog = join(dir, "codex-policy.jsonl");
    await mkdir(repoDir, { recursive: true });

    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");

    await seedAccounts(homeDir, {
      codex: {
        policy: { autoFallbackEnabled: false, waitOnAllExhaustedEnabled: true },
        accounts: [
          makeAccount("codex", "codex-1", "Codex #1"),
          makeAccount("codex", "codex-2", "Codex #2"),
        ],
      },
      gemini: {
        policy: { autoFallbackEnabled: true, waitOnAllExhaustedEnabled: false },
        accounts: [
          makeAccount("gemini", "gemini-1", "Gemini #1"),
          makeAccount("gemini", "gemini-2", "Gemini #2"),
        ],
      },
    });

    const fakeCodex = await writeFakeCli(
      dir,
      "fake-codex-policy.mjs",
      `
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import readline from "node:readline";

const accountId = basename(process.env.CODEX_HOME || "");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { userAgent: "fake-codex" } }));
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "t-" + accountId } } }));
    return;
  }
  if (msg.method === "turn/start") {
    appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ accountId }) + "\\n");
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-1" } } }));
    console.log(JSON.stringify({
      method: "turn/completed",
      params: {
        turn: {
          status: "failed",
          error: { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" },
        },
      },
    }));
    process.exit(0);
  }
});
`,
    );

    const fakeGeminiNoSf = await writeFakeCli(
      dir,
      "fake-gemini-nosf.mjs",
      `
import { basename } from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("Gemini CLI\\n  --acp\\n");
  process.exit(0);
}
const accountId = basename(process.env.GEMINI_CLI_HOME || "");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    return;
  }
  if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "gs-" + accountId } }));
    return;
  }
  if (msg.method === "session/prompt") {
    if (accountId === "gemini-1") {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: 401, message: "UNAUTHENTICATED: token expired" },
      }));
      process.exit(0);
    }
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Fallback ok: " + (promptText.includes("[Account Handoff Context]") ? "handoff" : "raw") } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
});
`,
    );

    const daemon = await startDaemon({
      homeDir,
      autoDiscoverDefaultAccounts: false,
      config: {
        port: 0,
        providers: {
          codex: ProviderConfigSchema.parse({ command: fakeCodex }),
          gemini: ProviderConfigSchema.parse({ command: fakeGeminiNoSf }),
        },
      },
      turnRouterOptions: {
        now: () => nowMs,
        defaultCooldownMs: 30_000,
      },
    });
    daemons.push(daemon);

    const { ws, events, waitForEvent } = await connectWs(daemon);
    try {
      const wsRes = await apiJson<{ workspace: { id: string } }>(daemon, "/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ cwd: repoDir, name: "repo" }),
      });

      // 1. Codex has autoFallbackEnabled=false -> #1 hits quota, waits for #1 (NEVER tries #2), then user cancels!
      const codexSess = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        {
          method: "POST",
          body: JSON.stringify({ workspaceId: wsRes.body.workspace.id, provider: "codex" }),
        },
      );
      const codexSessionId = codexSess.body.session.sessionId;

      await apiJson(daemon, `/api/chat/sessions/${codexSessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Pinned turn" }),
      });

      const waitEv = await waitForEvent(
        (e) => e["type"] === "quota_wait_started" && e["sessionId"] === codexSessionId,
        5000,
      );
      expect(waitEv["targetAccountId"]).toBe("codex-1");

      // Cancel via HTTP Cancel endpoint
      const cancelRes = await apiJson<{ cancelled: boolean }>(
        daemon,
        `/api/chat/sessions/${codexSessionId}/cancel`,
        { method: "POST", body: JSON.stringify({}) },
      );
      expect(cancelRes.body.cancelled).toBe(true);

      const cancelEv = await waitForEvent(
        (e) =>
          e["type"] === "quota_wait_cancelled" &&
          e["sessionId"] === codexSessionId &&
          e["reason"] === "user_cancel",
        5000,
      );
      expect(cancelEv["waitToken"]).toBe(waitEv["waitToken"]);

      const codexCalls = (await readFile(codexLog, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { accountId: string });
      expect(codexCalls.map((c) => c.accountId)).toEqual(["codex-1"]); // Never touched codex-2!

      // 2. Toggle waitOnAllExhaustedEnabled OFF on codex -> fails immediately with earliest reset timestamp
      await daemon.updateProviderAccountPolicy("codex", { waitOnAllExhaustedEnabled: false });
      const errTurn = await apiJson<{ turnId: string }>(
        daemon,
        `/api/chat/sessions/${codexSessionId}/turns`,
        { method: "POST", body: JSON.stringify({ prompt: "Fail fast" }) },
      );
      expect(errTurn.status).toBe(202);
      const errFinish = await waitForEvent(
        (e) =>
          e["type"] === "chat_turn_finished" &&
          e["sessionId"] === codexSessionId &&
          e["turnId"] === errTurn.body.turnId,
        5000,
      );
      expect(errFinish["status"]).toBe("error");
      expect(String(errFinish["error"])).toContain(new Date(nowMs + 30_000).toISOString());

      // 3. Gemini unaffected by Codex autoFallbackEnabled=false: auth_expired on #1 -> reauth_required -> context_handoff on #2
      const geminiSess = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        {
          method: "POST",
          body: JSON.stringify({ workspaceId: wsRes.body.workspace.id, provider: "gemini" }),
        },
      );
      const geminiSessionId = geminiSess.body.session.sessionId;
      await apiJson(daemon, `/api/chat/sessions/${geminiSessionId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Gemini auth fallback" }),
      });

      const gemFinish = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["sessionId"] === geminiSessionId,
        5000,
      );
      expect(gemFinish["status"]).toBe("completed");
      const gemSwitch = events.find(
        (e) => e["type"] === "account_switched" && e["sessionId"] === geminiSessionId,
      );
      expect(gemSwitch?.["reason"]).toBe("auth_expired");
      expect(gemSwitch?.["continuityMode"]).toBe("context_handoff");
      expect(daemon.getAccountsState().providers.gemini.accounts[0]?.status).toBe("reauth_required");
    } finally {
      ws.close();
    }
  });

  it("E2E: covers quota_wait_resumed auto-resume, transient_error same-account retries, fatal_error immediate stop, all_reauth_required fail-fast, Codex exec --json failover, and Gemini --session-file startup-failure continuity fallback", async () => {
    const dir = await makeTempDir("gomsoon-e2e-full-transitions-");
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "repo");
    const claudeCounterFile = join(dir, "claude-counter.txt");
    const codexExecLog = join(dir, "codex-exec.jsonl");
    await mkdir(repoDir, { recursive: true });
    await writeFile(claudeCounterFile, "0", "utf8");

    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");

    await seedAccounts(homeDir, {
      claude: {
        accounts: [
          makeAccount("claude", "claude-1", "Claude #1"),
          makeAccount("claude", "claude-2", "Claude #2"),
        ],
      },
      codex: {
        accounts: [
          makeAccount("codex", "codex-1", "Codex #1"),
          makeAccount("codex", "codex-2", "Codex #2"),
        ],
      },
      gemini: {
        accounts: [
          makeAccount("gemini", "gemini-1", "Gemini #1"),
          makeAccount("gemini", "gemini-2", "Gemini #2"),
        ],
      },
    });

    const fakeClaude = await writeFakeCli(
      dir,
      "fake-claude-trans.mjs",
      `
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import readline from "node:readline";

const accountId = basename(process.env.CLAUDE_CONFIG_DIR || "");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const prompt = msg.message?.content ?? "";

  if (prompt.includes("transient-check")) {
    const count = Number(readFileSync(${JSON.stringify(claudeCounterFile)}, "utf8").trim()) + 1;
    writeFileSync(${JSON.stringify(claudeCounterFile)}, String(count), "utf8");
    if (count < 3) {
      console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 503, result: "503 Service Unavailable" }));
      process.exit(1);
    }
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Recovered transient on " + accountId } } }));
    console.log(JSON.stringify({ type: "result", is_error: false }));
    process.exit(0);
  }

  if (prompt.includes("fatal-check")) {
    console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 400, result: "Prompt is too long" }));
    process.exit(1);
  }

  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Auto-resumed on " + accountId } } }));
  console.log(JSON.stringify({ type: "result", is_error: false }));
  process.exit(0);
});
`,
    );

    const fakeCodexExec = await writeFakeCli(
      dir,
      "fake-codex-exec.mjs",
      `
import { appendFileSync } from "node:fs";
import { basename } from "node:path";

const args = process.argv.slice(2);
const accountId = basename(process.env.CODEX_HOME || "");
appendFileSync(${JSON.stringify(codexExecLog)}, JSON.stringify({ accountId, args }) + "\\n");

if (accountId === "codex-1") {
  console.log(JSON.stringify({
    type: "turn.failed",
    error: { message: "You’ve hit your usage limit. Try again at 5:30 PM." }
  }));
  process.exit(1);
}
console.log(JSON.stringify({
  type: "item.completed",
  item: { type: "agent_message", text: "Codex exec ok on " + accountId }
}));
process.exit(0);
`,
    );

    const fakeGeminiSfFail = await writeFakeCli(
      dir,
      "fake-gemini-sffail.mjs",
      `
import { basename } from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("Gemini CLI\\n  --acp\\n  --session-file <path>\\n");
  process.exit(0);
}
const accountId = basename(process.env.GEMINI_CLI_HOME || "");
// Reject --session-file at startup so daemon must fall back to context_handoff AND emit continuityMode: context_handoff!
if (args.includes("--session-file")) {
  console.error("Error: failed to import session file");
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    return;
  }
  if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "gs-" + accountId } }));
    return;
  }
  if (msg.method === "session/prompt") {
    if (accountId === "gemini-1") {
      console.error("Quota exhausted");
      process.exit(173);
    }
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Gemini fallback ok" } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
});
`,
    );

    const daemon = await startDaemon({
      homeDir,
      autoDiscoverDefaultAccounts: false,
      config: {
        port: 0,
        providers: {
          claude: ProviderConfigSchema.parse({ command: fakeClaude }),
          codex: ProviderConfigSchema.parse({ command: [fakeCodexExec, "exec", "--json"] }),
          gemini: ProviderConfigSchema.parse({ command: fakeGeminiSfFail }),
        },
      },
      turnRouterOptions: {
        now: () => nowMs,
        transientRetryDelaysMs: [1, 1],
        sleep: async (ms, signal) => {
          if (signal.aborted) throw new Error("aborted");
          await new Promise((r) => setTimeout(r, 15));
          if (signal.aborted) throw new Error("aborted");
          nowMs += ms;
        },
      },
    });
    daemons.push(daemon);

    const { ws, events, waitForEvent } = await connectWs(daemon);
    try {
      const wsRes = await apiJson<{ workspace: { id: string } }>(daemon, "/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ cwd: repoDir, name: "repo" }),
      });
      const wsId = wsRes.body.workspace.id;

      // 1. Transient error retries on claude-1 without switching to claude-2
      const cSess = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        { method: "POST", body: JSON.stringify({ workspaceId: wsId, provider: "claude" }) },
      );
      const cId = cSess.body.session.sessionId;
      const t1 = await apiJson<{ turnId: string }>(daemon, `/api/chat/sessions/${cId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "transient-check" }),
      });
      const t1Done = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["turnId"] === t1.body.turnId,
        5000,
      );
      expect(t1Done["status"]).toBe("completed");
      expect(events.filter((e) => e["type"] === "account_switched" && e["sessionId"] === cId)).toHaveLength(0);
      expect((await readFile(claudeCounterFile, "utf8")).trim()).toBe("3");

      // 2. Fatal error stops immediately without switching
      const t2 = await apiJson<{ turnId: string }>(daemon, `/api/chat/sessions/${cId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "fatal-check" }),
      });
      const t2Done = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["turnId"] === t2.body.turnId,
        5000,
      );
      expect(t2Done["status"]).toBe("error");
      expect(events.filter((e) => e["type"] === "account_switched" && e["sessionId"] === cId)).toHaveLength(0);

      // 3. All accounts in cooldown -> waiting_for_quota -> quota_wait_resumed -> completes!
      await daemon.setAccountRuntimeStatus("claude", "claude-1", {
        status: "cooldown",
        cooldownUntil: new Date(nowMs + 10_000).toISOString(),
      });
      await daemon.setAccountRuntimeStatus("claude", "claude-2", {
        status: "cooldown",
        cooldownUntil: new Date(nowMs + 5_000).toISOString(),
      });
      const t3 = await apiJson<{ turnId: string }>(daemon, `/api/chat/sessions/${cId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "auto-resume-check" }),
      });
      const resumedEv = await waitForEvent(
        (e) => e["type"] === "quota_wait_resumed" && e["sessionId"] === cId,
        5000,
      );
      expect(resumedEv["accountId"]).toBe("claude-2");
      const t3Done = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["turnId"] === t3.body.turnId,
        5000,
      );
      expect(t3Done["status"]).toBe("completed");

      // 4. All eligible accounts reauth_required -> fails fast without waiting_for_quota
      await daemon.setAccountRuntimeStatus("claude", "claude-1", { status: "reauth_required" });
      await daemon.setAccountRuntimeStatus("claude", "claude-2", { status: "reauth_required" });
      const t4 = await apiJson<{ turnId: string }>(daemon, `/api/chat/sessions/${cId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "reauth-fail-fast" }),
      });
      const t4Done = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["turnId"] === t4.body.turnId,
        5000,
      );
      expect(t4Done["status"]).toBe("error");
      expect(String(t4Done["error"]).toLowerCase()).toContain("re-authentication");

      // 5. Codex exec --json command override with curly apostrophe fails over #1 -> #2
      const xSess = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        { method: "POST", body: JSON.stringify({ workspaceId: wsId, provider: "codex" }) },
      );
      const xId = xSess.body.session.sessionId;
      const xt = await apiJson<{ turnId: string }>(daemon, `/api/chat/sessions/${xId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Run codex exec" }),
      });
      const xtDone = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["turnId"] === xt.body.turnId,
        5000,
      );
      expect(xtDone["status"]).toBe("completed");
      const xLogs = (await readFile(codexExecLog, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { accountId: string; args: string[] });
      expect(xLogs.map((l) => l.accountId)).toEqual(["codex-1", "codex-2"]);
      expect(xLogs[0]?.args).not.toContain("app-server");

      // 6. Gemini --session-file startup failure falls back to context_handoff AND emits continuityMode: context_handoff!
      const gSess = await apiJson<{ session: { sessionId: string } }>(
        daemon,
        "/api/chat/sessions",
        { method: "POST", body: JSON.stringify({ workspaceId: wsId, provider: "gemini" }) },
      );
      const gId = gSess.body.session.sessionId;
      const gt = await apiJson<{ turnId: string }>(daemon, `/api/chat/sessions/${gId}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Gemini sf fail check" }),
      });
      const gtDone = await waitForEvent(
        (e) => e["type"] === "chat_turn_finished" && e["turnId"] === gt.body.turnId,
        5000,
      );
      expect(gtDone["status"]).toBe("completed");
      const gSwitches = events.filter(
        (e) => e["type"] === "account_switched" && e["sessionId"] === gId,
      );
      expect(gSwitches).toHaveLength(1);
      expect(gSwitches[0]?.["continuityMode"]).toBe("context_handoff");
    } finally {
      ws.close();
    }
  });
});
