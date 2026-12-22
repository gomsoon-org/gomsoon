import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AccountOnboardingSession,
  AccountsState,
  ProviderAccount,
  ProviderAccountPolicy,
} from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startDaemon, type RunningDaemon } from "../index.js";

async function makeExecutable(filePath: string, source: string): Promise<string> {
  await writeFile(filePath, source, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

async function createFakeClis(binDir: string, logDir: string) {
  await mkdir(binDir, { recursive: true });
  await mkdir(logDir, { recursive: true });

  const claudeBin = await makeExecutable(
    join(binDir, "fake-claude"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const args = process.argv.slice(2);
const configDir = process.env.CLAUDE_CONFIG_DIR || process.env.DEFAULT_CLAUDE_DIR;

if (args[0] === "auth" && args[1] === "status") {
  const marker = configDir ? path.join(configDir, ".fake-auth.json") : "";
  if (marker && fs.existsSync(marker)) {
    const data = JSON.parse(fs.readFileSync(marker, "utf8"));
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: data.email || "c@example.com" }) + "\\n");
    process.exit(0);
  }
  process.exit(1);
}

if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write("Visit https://claude.ai/oauth/authorize?code_challenge=xyz\\n");
  process.stdout.write("Enter authorization code:\\n");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (line.trim() === "ok-claude-code") {
      fs.writeFileSync(path.join(configDir, ".fake-auth.json"), JSON.stringify({ email: "work@claude.ai" }), "utf8");
      rl.close();
      process.exit(0);
    }
  });
  return;
}

if (args[0] === "auth" && args[1] === "logout") {
  fs.appendFileSync(path.join(${JSON.stringify(logDir)}, "logout.log"), "claude:" + configDir + "\\n");
  process.exit(0);
}
process.exit(0);
`,
  );

  const codexBin = await makeExecutable(
    join(binDir, "fake-codex"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const codexHome = process.env.CODEX_HOME || process.env.DEFAULT_CODEX_DIR;

if (args[0] === "login" && args[1] === "status") {
  const authPath = codexHome ? path.join(codexHome, "auth.json") : "";
  if (authPath && fs.existsSync(authPath)) {
    process.stderr.write("Logged in using ChatGPT\\n");
    process.exit(0);
  }
  process.exit(1);
}

if (args[0] === "login") {
  if (args.includes("--device-auth")) {
    process.stdout.write("Visit https://auth.openai.com/codex/device and enter code: AB12-CD34\\n");
  } else {
    process.stdout.write("Visit https://auth.openai.com/oauth/start\\n");
  }
  setTimeout(() => {
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "cx" } }), "utf8");
    process.exit(0);
  }, 50);
  return;
}

if (args[0] === "logout") {
  fs.appendFileSync(path.join(${JSON.stringify(logDir)}, "logout.log"), "codex:" + codexHome + "\\n");
  process.exit(0);
}
process.exit(0);
`,
  );

  const geminiBin = await makeExecutable(
    join(binDir, "fake-gemini"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const geminiHome = process.env.GEMINI_CLI_HOME;
process.stdout.write("Open https://accounts.google.com/o/oauth2/v2/auth?client_id=gem\\n");
process.stdout.write("Paste auth code:\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "gem-code-1") {
    const dir = path.join(geminiHome, ".gemini");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "oauth_creds.json"), JSON.stringify({ access_token: "gtok" }), "utf8");
    fs.writeFileSync(path.join(dir, "google_accounts.json"), JSON.stringify({ active: "g2@gmail.com" }), "utf8");
    rl.close();
    process.exit(0);
  }
});
`,
  );

  return { claudeBin, codexBin, geminiBin };
}

async function waitFor<T>(predicate: () => T | undefined | false | null, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("daemon multi-account HTTP/WebSocket integration", () => {
  let daemon: RunningDaemon | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("exposes end-to-end multi-account CRUD, OAuth onboarding, buildAccountLaunch hygiene, restart persistence, and WS sync", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-daemon-acc-e2e-"));
    const gomsoonHome = join(tempDir, "gomsoon");
    const hostHome = join(tempDir, "host-home");
    const claudeDir = join(hostHome, ".claude");
    const codexDir = join(hostHome, ".codex");
    const geminiDir = join(hostHome, ".gemini");
    const agentsDir = join(hostHome, ".agents");
    const logDir = join(tempDir, "logs");

    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(join(geminiDir, "antigravity-cli"), { recursive: true });
    await mkdir(join(agentsDir, "skills", "shared-skill"), { recursive: true });
    await writeFile(join(claudeDir, ".fake-auth.json"), JSON.stringify({ email: "host@claude.ai" }), "utf8");
    await writeFile(join(claudeDir, "CLAUDE.md"), "# Host Rules", "utf8");
    await writeFile(join(codexDir, "auth.json"), JSON.stringify({ tokens: { access_token: "host-cx" } }), "utf8");

    const { claudeBin, codexBin, geminiBin } = await createFakeClis(join(tempDir, "bin"), logDir);

    daemon = await startDaemon({
      homeDir: gomsoonHome,
      config: {
        host: "127.0.0.1",
        port: 0,
        providers: {
          claude: { command: claudeBin, env: {}, unsetEnv: [], enabled: true, additionalModels: [] },
          codex: { command: codexBin, env: {}, unsetEnv: [], enabled: true, additionalModels: [] },
          gemini: { command: geminiBin, env: {}, unsetEnv: [], enabled: true, additionalModels: [] },
        },
      },
      baseEnv: {
        PATH: process.env.PATH,
        DEFAULT_CLAUDE_DIR: claudeDir,
        DEFAULT_CODEX_DIR: codexDir,
        ANTHROPIC_API_KEY: "sk-ambient-leak",
        OPENAI_API_KEY: "sk-openai-leak",
        GEMINI_API_KEY: "gm-leak",
        GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: "true",
      },
      accountRoots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
    });

    const baseUrl = `http://${daemon.host}:${daemon.port}`;
    const wsMessages: Array<{ type: string; [key: string]: unknown }> = [];
    const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
    ws.on("message", (data) => {
      wsMessages.push(JSON.parse(String(data)) as { type: string });
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // hello event carries initial discovered accounts (claude & codex discovered, unauth gemini ignored)
    const hello = await waitFor(() => wsMessages.find((m) => m.type === "hello"));
    const helloAccounts = hello["accounts"] as AccountsState;
    expect(helloAccounts.providers.claude.accounts).toHaveLength(1);
    expect(helloAccounts.providers.codex.accounts).toHaveLength(1);
    expect(helloAccounts.providers.gemini.accounts).toHaveLength(0);

    // GET /api/accounts
    const getRes = await fetch(`${baseUrl}/api/accounts`);
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { accounts: AccountsState };
    expect(getJson.accounts.providers.claude.policy.autoFallbackEnabled).toBe(true);
    expect(getJson.accounts.providers.claude.policy.waitOnAllExhaustedEnabled).toBe(true);

    // Start Claude isolated onboarding via HTTP, submit PKCE code, verify WS broadcast
    const startRes = await fetch(`${baseUrl}/api/accounts/onboarding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "claude", label: "Work Claude" }),
    });
    expect(startRes.status).toBe(201);
    const { session: claudeSess } = (await startRes.json()) as {
      session: AccountOnboardingSession;
    };

    await waitFor(() =>
      wsMessages.find(
        (m) =>
          m.type === "account_auth_updated" &&
          (m["session"] as AccountOnboardingSession).sessionId === claudeSess.sessionId &&
          Boolean((m["session"] as AccountOnboardingSession).authUrl),
      ),
    );

    const inputRes = await fetch(`${baseUrl}/api/accounts/onboarding/${claudeSess.sessionId}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "ok-claude-code" }),
    });
    expect(inputRes.status).toBe(200);

    await waitFor(() =>
      wsMessages.find(
        (m) =>
          m.type === "account_auth_updated" &&
          (m["session"] as AccountOnboardingSession).sessionId === claudeSess.sessionId &&
          (m["session"] as AccountOnboardingSession).status === "succeeded",
      ),
    );

    // Start Gemini isolated onboarding via HTTP and submit PKCE code
    const gemStartRes = await fetch(`${baseUrl}/api/accounts/onboarding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "gemini", label: "Gemini #1" }),
    });
    expect(gemStartRes.status).toBe(201);
    const { session: gemSess } = (await gemStartRes.json()) as {
      session: AccountOnboardingSession;
    };
    await waitFor(() =>
      wsMessages.find(
        (m) =>
          m.type === "account_auth_updated" &&
          (m["session"] as AccountOnboardingSession).sessionId === gemSess.sessionId &&
          Boolean((m["session"] as AccountOnboardingSession).authUrl),
      ),
    );
    await fetch(`${baseUrl}/api/accounts/onboarding/${gemSess.sessionId}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "gem-code-1" }),
    });
    await waitFor(() =>
      wsMessages.find(
        (m) =>
          m.type === "account_auth_updated" &&
          (m["session"] as AccountOnboardingSession).sessionId === gemSess.sessionId &&
          (m["session"] as AccountOnboardingSession).status === "succeeded",
      ),
    );

    // buildAccountLaunch injects isolated config dir & strips ambient credential env
    const claudeLaunch = await daemon.buildAccountLaunch("claude", claudeSess.accountId);
    expect(claudeLaunch.accountId).toBe(claudeSess.accountId);
    expect(claudeLaunch.env["CLAUDE_CONFIG_DIR"]).toContain(claudeSess.accountId);
    expect(claudeLaunch.env["ANTHROPIC_API_KEY"]).toBeUndefined();

    const geminiLaunch = await daemon.buildAccountLaunch("gemini", gemSess.accountId);
    expect(geminiLaunch.env["GEMINI_CLI_HOME"]).toContain(gemSess.accountId);
    expect(geminiLaunch.env["GEMINI_FORCE_FILE_STORAGE"]).toBe("true");
    expect(geminiLaunch.env["GEMINI_FORCE_ENCRYPTED_FILE_STORAGE"]).toBeUndefined();
    expect(geminiLaunch.env["GEMINI_API_KEY"]).toBeUndefined();

    // Reorder, rename, toggle enabled, toggle policy, and manual cooldown reset over HTTP
    const defaultClaudeId = helloAccounts.providers.claude.accounts[0]!.id;
    const orderRes = await fetch(`${baseUrl}/api/accounts/claude/order`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountIds: [claudeSess.accountId, defaultClaudeId] }),
    });
    expect(orderRes.status).toBe(200);

    // Rejects invalid reorder with 400
    const badOrderRes = await fetch(`${baseUrl}/api/accounts/claude/order`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountIds: [claudeSess.accountId] }),
    });
    expect(badOrderRes.status).toBe(400);

    const patchAccRes = await fetch(`${baseUrl}/api/accounts/claude/${claudeSess.accountId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Renamed Work", enabled: false }),
    });
    expect(patchAccRes.status).toBe(200);
    const { account: patchedAcc } = (await patchAccRes.json()) as { account: ProviderAccount };
    expect(patchedAcc.label).toBe("Renamed Work");
    expect(patchedAcc.enabled).toBe(false);

    const policyRes = await fetch(`${baseUrl}/api/accounts/claude/policy`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoFallbackEnabled: false }),
    });
    expect(policyRes.status).toBe(200);
    const { policy } = (await policyRes.json()) as { policy: ProviderAccountPolicy };
    expect(policy.autoFallbackEnabled).toBe(false);

    await daemon.setAccountRuntimeStatus("claude", defaultClaudeId, {
      status: "cooldown",
      cooldownUntil: "2026-12-23T01:00:00.000Z",
      lastError: "quota hit",
    });
    const resetRes = await fetch(
      `${baseUrl}/api/accounts/claude/${defaultClaudeId}/reset-cooldown`,
      { method: "POST" },
    );
    expect(resetRes.status).toBe(200);
    const { account: resetAcc } = (await resetRes.json()) as { account: ProviderAccount };
    expect(resetAcc.status).toBe("ready");
    expect(resetAcc.cooldownUntil).toBeNull();

    // Verify accounts_updated WS broadcasts were emitted
    expect(wsMessages.some((m) => m.type === "accounts_updated")).toBe(true);

    // Codex isolated onboarding (device-auth), launch env hygiene, and logout cleanup
    const codexStartRes = await fetch(`${baseUrl}/api/accounts/onboarding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", label: "Codex Work", mode: "device_auth" }),
    });
    expect(codexStartRes.status).toBe(201);
    const { session: codexSess } = (await codexStartRes.json()) as {
      session: AccountOnboardingSession;
    };
    await waitFor(() =>
      wsMessages.find(
        (m) =>
          m.type === "account_auth_updated" &&
          (m["session"] as AccountOnboardingSession).sessionId === codexSess.sessionId &&
          (m["session"] as AccountOnboardingSession).status === "succeeded",
      ),
    );
    const codexLaunch = await daemon.buildAccountLaunch("codex", codexSess.accountId);
    expect(codexLaunch.env["CODEX_HOME"]).toContain(codexSess.accountId);
    expect(codexLaunch.env["OPENAI_API_KEY"]).toBeUndefined();

    // Restart daemon and verify priority order, label, enabled flag, policy, and cooldown reset persisted
    ws.close();
    await daemon.close();
    daemon = await startDaemon({
      homeDir: gomsoonHome,
      config: {
        host: "127.0.0.1",
        port: 0,
        providers: {
          claude: { command: claudeBin, env: {}, unsetEnv: [], enabled: true, additionalModels: [] },
          codex: { command: codexBin, env: {}, unsetEnv: [], enabled: true, additionalModels: [] },
          gemini: { command: geminiBin, env: {}, unsetEnv: [], enabled: true, additionalModels: [] },
        },
      },
      baseEnv: {
        PATH: process.env.PATH,
        DEFAULT_CLAUDE_DIR: claudeDir,
        DEFAULT_CODEX_DIR: codexDir,
      },
      accountRoots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
    });
    const restartedUrl = `http://${daemon.host}:${daemon.port}`;
    const afterRestartRes = await fetch(`${restartedUrl}/api/accounts`);
    const { accounts: afterRestart } = (await afterRestartRes.json()) as {
      accounts: AccountsState;
    };
    expect(afterRestart.providers.claude.accounts.map((a) => a.id)).toEqual([
      claudeSess.accountId,
      defaultClaudeId,
    ]);
    expect(afterRestart.providers.claude.accounts[0]?.label).toBe("Renamed Work");
    expect(afterRestart.providers.claude.accounts[0]?.enabled).toBe(false);
    expect(afterRestart.providers.claude.accounts[1]?.status).toBe("ready");
    expect(afterRestart.providers.claude.policy.autoFallbackEnabled).toBe(false);

    // Delete default_cli (preserves host creds) and delete isolated claude/codex/gemini accounts
    const delDefaultRes = await fetch(`${restartedUrl}/api/accounts/claude/${defaultClaudeId}`, {
      method: "DELETE",
    });
    expect(delDefaultRes.status).toBe(200);
    expect((await stat(join(claudeDir, ".fake-auth.json"))).isFile()).toBe(true);

    const isolatedPath = claudeLaunch.env["CLAUDE_CONFIG_DIR"]!;
    const delIsoRes = await fetch(`${restartedUrl}/api/accounts/claude/${claudeSess.accountId}`, {
      method: "DELETE",
    });
    expect(delIsoRes.status).toBe(200);
    await expect(lstat(isolatedPath)).rejects.toThrow();

    const codexIsoPath = codexLaunch.env["CODEX_HOME"]!;
    const delCodexRes = await fetch(`${restartedUrl}/api/accounts/codex/${codexSess.accountId}`, {
      method: "DELETE",
    });
    expect(delCodexRes.status).toBe(200);
    await expect(lstat(codexIsoPath)).rejects.toThrow();

    const geminiIsoPath = geminiLaunch.env["GEMINI_CLI_HOME"]!;
    const delGemRes = await fetch(`${restartedUrl}/api/accounts/gemini/${gemSess.accountId}`, {
      method: "DELETE",
    });
    expect(delGemRes.status).toBe(200);
    await expect(lstat(geminiIsoPath)).rejects.toThrow();

    const logoutLog = await readFile(join(logDir, "logout.log"), "utf8");
    expect(logoutLog).toContain(`claude:${isolatedPath}`);
    expect(logoutLog).toContain(`codex:${codexIsoPath}`);
  });
});
