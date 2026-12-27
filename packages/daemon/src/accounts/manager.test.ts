import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonConfigSchema, type AccountsState, type AccountOnboardingSession } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AccountManager } from "./manager.js";

async function makeExecutable(filePath: string, source: string): Promise<string> {
  await writeFile(filePath, source, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

async function createFakeAccountClis(binDir: string, logDir: string) {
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
const logFile = path.join(${JSON.stringify(logDir)}, "claude.log");
fs.appendFileSync(logFile, JSON.stringify({ args, configDir, apiKey: process.env.ANTHROPIC_API_KEY || null }) + "\\n");

if (args[0] === "auth" && args[1] === "status") {
  const marker = configDir ? path.join(configDir, ".fake-auth.json") : "";
  if (marker && fs.existsSync(marker)) {
    const data = JSON.parse(fs.readFileSync(marker, "utf8"));
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: data.email || "claude@example.com" }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ loggedIn: false }) + "\\n");
  process.exit(1);
}

if (args[0] === "auth" && args[1] === "login") {
  if (process.env.FAKE_HANG === "1") {
    const pidFile = path.join(configDir, "login.pid");
    fs.writeFileSync(pidFile, String(process.pid), "utf8");
    if (process.env.FAKE_IGNORE_SIGTERM === "1") {
      process.on("SIGTERM", () => {});
    }
    process.stdout.write("Open https://claude.ai/oauth/authorize?state=hang in your browser\\n");
    setInterval(() => {}, 10000);
    return;
  }
  process.stdout.write("Open https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&code_challenge=abc123 in your browser\\n");
  process.stdout.write("Paste authorization code if prompted:\\n");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const code = line.trim();
    if (code === "pkce-code-ok") {
      fs.writeFileSync(path.join(configDir, ".fake-auth.json"), JSON.stringify({ email: "claude-2@example.com" }), "utf8");
      process.stdout.write("Login successful!\\n");
      rl.close();
      process.exit(0);
    }
  });
  return;
}

if (args[0] === "auth" && args[1] === "logout") {
  const marker = path.join(configDir, ".fake-auth.json");
  if (fs.existsSync(marker)) fs.unlinkSync(marker);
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
const logFile = path.join(${JSON.stringify(logDir)}, "codex.log");
fs.appendFileSync(logFile, JSON.stringify({ args, codexHome, apiKey: process.env.OPENAI_API_KEY || null }) + "\\n");

if (args[0] === "login" && args[1] === "status") {
  const authPath = codexHome ? path.join(codexHome, "auth.json") : "";
  if (authPath && fs.existsSync(authPath)) {
    process.stderr.write("Logged in using ChatGPT\\n");
    process.exit(0);
  }
  process.stderr.write("Not logged in\\n");
  process.exit(1);
}

if (args[0] === "login") {
  const isDevice = args.includes("--device-auth");
  if (isDevice && process.env.FAKE_CODEX_DEVICE_404 === "1") {
    process.stderr.write("Error: HTTP 404 Not Found: device auth is not enabled for this workspace\\n");
    process.exit(1);
  }
  if (isDevice) {
    process.stdout.write("To sign in, visit https://auth.openai.com/codex/device and enter code: WXYZ-9876\\n");
  } else {
    process.stdout.write("Open https://auth.openai.com/oauth/authorize?client_id=codex in your browser\\n");
  }
  setTimeout(() => {
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "tok" } }), "utf8");
    process.stdout.write("Successfully logged in\\n");
    process.exit(0);
  }, 60);
  return;
}

if (args[0] === "logout") {
  const authPath = path.join(codexHome, "auth.json");
  if (fs.existsSync(authPath)) fs.unlinkSync(authPath);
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
const logFile = path.join(${JSON.stringify(logDir)}, "gemini.log");
fs.appendFileSync(logFile, JSON.stringify({
  geminiHome,
  forceFile: process.env.GEMINI_FORCE_FILE_STORAGE || null,
  forceEncrypted: process.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE || null,
  apiKey: process.env.GEMINI_API_KEY || null,
}) + "\\n");

process.stdout.write("Please visit https://accounts.google.com/o/oauth2/v2/auth?scope=gemini to authorize\\n");
process.stdout.write("Enter authorization code: \\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "gemini-pkce-code") {
    const dir = path.join(geminiHome, ".gemini");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "oauth_creds.json"), JSON.stringify({ access_token: "gem-tok", refresh_token: "gem-ref" }), "utf8");
    fs.writeFileSync(path.join(dir, "google_accounts.json"), JSON.stringify({ active: "gemini2@example.com", old: [] }), "utf8");
    process.stdout.write("Authenticated successfully\\n");
    rl.close();
    process.exit(0);
  }
});
`,
  );

  return { claudeBin, codexBin, geminiBin };
}

async function waitFor<T>(
  predicate: () => T | undefined | false | null,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("AccountManager", () => {
  let tempDir: string | undefined;
  let manager: AccountManager | undefined;

  afterEach(async () => {
    if (manager) {
      await manager.dispose();
      manager = undefined;
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("auto-discovers verified default CLI logins as priority #1 and ignores unauthenticated ~/.gemini", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-acc-discover-"));
    const gomsoonHome = join(tempDir, "gomsoon");
    const hostHome = join(tempDir, "host-home");
    const claudeDir = join(hostHome, ".claude");
    const codexDir = join(hostHome, ".codex");
    const geminiDir = join(hostHome, ".gemini");
    const agentsDir = join(hostHome, ".agents");

    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    // Unauthenticated Antigravity-only ~/.gemini (and arbitrary non-credential JSON or active:null)
    await mkdir(join(geminiDir, "antigravity-cli"), { recursive: true });
    await writeFile(join(geminiDir, "gemini-credentials.json"), JSON.stringify({ theme: "dark" }), "utf8");
    await writeFile(join(claudeDir, ".fake-auth.json"), JSON.stringify({ email: "me@claude.ai" }), "utf8");
    await writeFile(join(codexDir, "auth.json"), JSON.stringify({ tokens: { access_token: "t" } }), "utf8");

    const { claudeBin, codexBin, geminiBin } = await createFakeAccountClis(
      join(tempDir, "bin"),
      join(tempDir, "logs"),
    );

    const config = DaemonConfigSchema.parse({
      providers: {
        claude: { command: claudeBin },
        codex: { command: codexBin },
        gemini: { command: geminiBin },
      },
    });

    manager = await AccountManager.create({
      homeDir: gomsoonHome,
      getConfig: () => config,
      baseEnv: {
        PATH: process.env.PATH,
        DEFAULT_CLAUDE_DIR: claudeDir,
        DEFAULT_CODEX_DIR: codexDir,
        ANTHROPIC_API_KEY: "sk-must-be-stripped",
        OPENAI_API_KEY: "sk-must-be-stripped",
      },
      roots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
    });

    const state = manager.getState();
    expect(state.providers.claude.accounts).toHaveLength(1);
    expect(state.providers.claude.accounts[0]?.kind).toBe("default_cli");
    expect(state.providers.claude.accounts[0]?.accountHint).toBe("me@claude.ai");
    expect(state.providers.codex.accounts).toHaveLength(1);
    expect(state.providers.codex.accounts[0]?.kind).toBe("default_cli");
    // Unauthenticated Antigravity ~/.gemini MUST be ignored
    expect(state.providers.gemini.accounts).toHaveLength(0);

    // Stale oauth_creds.json paired with google_accounts.json { active: null } MUST also be ignored
    await writeFile(
      join(geminiDir, "oauth_creds.json"),
      JSON.stringify({ access_token: "stale-gem-token" }),
      "utf8",
    );
    await writeFile(
      join(geminiDir, "google_accounts.json"),
      JSON.stringify({ active: null, old: ["old@gmail.com"] }),
      "utf8",
    );
    await manager.discoverDefaultAccounts(["gemini"]);
    expect(manager.getState().providers.gemini.accounts).toHaveLength(0);

    // Now set valid active account and re-discover
    await writeFile(
      join(geminiDir, "google_accounts.json"),
      JSON.stringify({ active: "me@gmail.com", old: [] }),
      "utf8",
    );
    await manager.discoverDefaultAccounts(["gemini"]);
    expect(manager.getState().providers.gemini.accounts).toHaveLength(1);
    expect(manager.getState().providers.gemini.accounts[0]?.kind).toBe("default_cli");
    expect(manager.getState().providers.gemini.accounts[0]?.accountHint).toBe("me@gmail.com");

    // Persistence file has 0600 permissions
    const storeStat = await stat(join(gomsoonHome, "accounts.json"));
    expect(storeStat.mode & 0o777).toBe(0o600);
  });

  it("runs isolated OAuth onboarding for claude, codex (device-auth + 404), and gemini, and supports CRUD + restart persistence", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-acc-oauth-"));
    const gomsoonHome = join(tempDir, "gomsoon");
    const hostHome = join(tempDir, "host-home");
    const claudeDir = join(hostHome, ".claude");
    const codexDir = join(hostHome, ".codex");
    const geminiDir = join(hostHome, ".gemini");
    const agentsDir = join(hostHome, ".agents");
    const logDir = join(tempDir, "logs");

    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(geminiDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });
    await writeFile(join(claudeDir, ".fake-auth.json"), JSON.stringify({ email: "host@claude.ai" }), "utf8");

    const { claudeBin, codexBin, geminiBin } = await createFakeAccountClis(
      join(tempDir, "bin"),
      logDir,
    );

    const config = DaemonConfigSchema.parse({
      providers: {
        claude: { command: claudeBin },
        codex: { command: codexBin },
        gemini: { command: geminiBin },
      },
    });

    const stateSnapshots: AccountsState[] = [];
    const authUpdates: AccountOnboardingSession[] = [];

    manager = await AccountManager.create({
      homeDir: gomsoonHome,
      getConfig: () => config,
      baseEnv: {
        PATH: process.env.PATH,
        DEFAULT_CLAUDE_DIR: claudeDir,
        DEFAULT_CODEX_DIR: codexDir,
        GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: "true",
      },
      roots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
      onAccountsChanged: (s) => stateSnapshots.push(s),
      onAuthSessionChanged: (s) => authUpdates.push(s),
    });

    // 1. Claude isolated onboarding with URL surfacing + manual PKCE input
    const claudeSession = await manager.startOnboarding({
      provider: "claude",
      label: "Claude Work",
    });
    const claudeAwaiting = await waitFor(() => {
      const s = manager!.getOnboardingSession(claudeSession.sessionId);
      return s?.authUrl && s.awaitingCodeInput ? s : undefined;
    });
    expect(claudeAwaiting.authUrl).toContain("https://claude.ai/oauth/authorize");
    expect(claudeAwaiting.awaitingCodeInput).toBe(true);
    expect(claudeAwaiting.signInCommand).toContain("CLAUDE_CONFIG_DIR=");

    await manager.submitOnboardingInput(claudeSession.sessionId, "pkce-code-ok");
    const claudeDone = await waitFor(() => {
      const s = manager!.getOnboardingSession(claudeSession.sessionId);
      return s?.status === "succeeded" ? s : undefined;
    });
    const claudeAcc2 = manager.getAccount("claude", claudeDone.accountId);
    expect(claudeAcc2?.status).toBe("ready");
    expect(claudeAcc2?.accountHint).toBe("claude-2@example.com");

    // 2. Codex device-auth onboarding surfaces URL + device code and marks ready
    const codexSession = await manager.startOnboarding({
      provider: "codex",
      label: "Codex Work",
      mode: "device_auth",
    });
    const codexDone = await waitFor(() => {
      const s = manager!.getOnboardingSession(codexSession.sessionId);
      return s?.status === "succeeded" ? s : undefined;
    });
    expect(codexDone.authUrl).toBe("https://auth.openai.com/codex/device");
    expect(codexDone.deviceCode).toBe("WXYZ-9876");
    expect(codexDone.awaitingCodeInput).toBe(false);
    expect(manager.getAccount("codex", codexDone.accountId)?.status).toBe("ready");

    // 3. Gemini isolated onboarding enforces GEMINI_FORCE_FILE_STORAGE=true & unsets encrypted flag
    const geminiSession = await manager.startOnboarding({
      provider: "gemini",
      label: "Gemini Personal",
    });
    await waitFor(() => {
      const s = manager!.getOnboardingSession(geminiSession.sessionId);
      return s?.authUrl && s.awaitingCodeInput ? s : undefined;
    });
    await manager.submitOnboardingInput(geminiSession.sessionId, "gemini-pkce-code");
    const geminiDone = await waitFor(() => {
      const s = manager!.getOnboardingSession(geminiSession.sessionId);
      return s?.status === "succeeded" ? s : undefined;
    });
    const geminiAcc = manager.getAccount("gemini", geminiDone.accountId);
    expect(geminiAcc?.status).toBe("ready");
    expect(geminiAcc?.accountHint).toBe("gemini2@example.com");

    const geminiLogs = (await readFile(join(logDir, "gemini.log"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(geminiLogs[0]?.["forceFile"]).toBe("true");
    expect(geminiLogs[0]?.["forceEncrypted"]).toBeNull();

    // 4. Reorder, rename, toggle enabled, update policies, and manual cooldown reset
    const claudeIds = manager.getState().providers.claude.accounts.map((a) => a.id);
    expect(claudeIds).toHaveLength(2);
    await manager.reorderAccounts("claude", [claudeIds[1]!, claudeIds[0]!]);
    expect(manager.getState().providers.claude.accounts.map((a) => a.id)).toEqual([
      claudeIds[1]!,
      claudeIds[0]!,
    ]);

    await manager.updateAccount("claude", claudeIds[1]!, {
      label: "Primary Work",
      enabled: false,
    });
    await manager.updatePolicy("claude", { autoFallbackEnabled: false });
    await manager.setAccountRuntimeStatus("claude", claudeIds[0]!, {
      status: "cooldown",
      cooldownUntil: "2026-12-23T00:00:00.000Z",
      lastError: "rate limited",
    });
    expect(manager.getAccount("claude", claudeIds[0]!)?.status).toBe("cooldown");

    const reset = await manager.resetCooldown("claude", claudeIds[0]!);
    expect(reset.status).toBe("ready");
    expect(reset.cooldownUntil).toBeNull();
    expect(reset.lastError).toBeNull();

    // 5. Restart manager and verify everything persisted atomically
    await manager.dispose();
    manager = await AccountManager.create({
      homeDir: gomsoonHome,
      getConfig: () => config,
      baseEnv: {
        PATH: process.env.PATH,
        DEFAULT_CLAUDE_DIR: claudeDir,
        DEFAULT_CODEX_DIR: codexDir,
      },
      roots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
    });

    const restored = manager.getState();
    expect(restored.providers.claude.accounts.map((a) => a.id)).toEqual([
      claudeIds[1]!,
      claudeIds[0]!,
    ]);
    expect(restored.providers.claude.accounts[0]?.label).toBe("Primary Work");
    expect(restored.providers.claude.accounts[0]?.enabled).toBe(false);
    expect(restored.providers.claude.policy.autoFallbackEnabled).toBe(false);
    expect(restored.providers.claude.policy.waitOnAllExhaustedEnabled).toBe(true);
    expect(stateSnapshots.length).toBeGreaterThan(0);
    expect(authUpdates.length).toBeGreaterThan(0);

    // 6. Removing default_cli unlinks without wiping host creds and stays unlinked across restart
    const defaultClaudeId = claudeIds[0]!;
    const removeDefault = await manager.removeAccount("claude", defaultClaudeId);
    expect(removeDefault.removed).toBe(true);
    expect(removeDefault.kind).toBe("default_cli");
    expect(removeDefault.logoutAttempted).toBe(false);
    expect((await stat(join(claudeDir, ".fake-auth.json"))).isFile()).toBe(true);

    // 7. Removing isolated account invokes provider logout and deletes isolated dir
    const isolatedClaudeId = claudeIds[1]!;
    const isolatedDir = manager.getIsolatedAccountDir("claude", isolatedClaudeId);
    expect((await lstat(isolatedDir)).isDirectory()).toBe(true);
    // A folder where a file belongs: the launch error must not carry the path to paired devices.
    const blocked = join(isolatedDir, "settings.json");
    await rm(blocked, { force: true });
    await mkdir(blocked);
    await writeFile(join(claudeDir, "settings.json"), "{}");
    await expect(manager.prepareLaunchOverride("claude", isolatedClaudeId)).rejects.toThrow(
      /^Could not prepare the account folder \(E[A-Z]+\)$/,
    );
    await rm(blocked, { recursive: true });
    const removeIsolated = await manager.removeAccount("claude", isolatedClaudeId);
    expect(removeIsolated.removed).toBe(true);
    expect(removeIsolated.kind).toBe("isolated");
    expect(removeIsolated.logoutAttempted).toBe(true);
    await expect(lstat(isolatedDir)).rejects.toThrow();

    const logoutLog = await readFile(join(logDir, "logout.log"), "utf8");
    expect(logoutLog).toContain(`claude:${isolatedDir}`);

    // Restart: unlinked default_cli must NOT be auto-re-added
    await manager.dispose();
    manager = await AccountManager.create({
      homeDir: gomsoonHome,
      getConfig: () => config,
      baseEnv: {
        PATH: process.env.PATH,
        DEFAULT_CLAUDE_DIR: claudeDir,
        DEFAULT_CODEX_DIR: codexDir,
      },
      roots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
    });
    expect(manager.getState().providers.claude.accounts).toHaveLength(0);
  });

  it("cleans up subprocesses and isolated dirs on cancel, timeout, and codex device-auth 404", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-acc-cleanup-"));
    const gomsoonHome = join(tempDir, "gomsoon");
    const hostHome = join(tempDir, "host-home");
    const claudeDir = join(hostHome, ".claude");
    const codexDir = join(hostHome, ".codex");
    const geminiDir = join(hostHome, ".gemini");
    const agentsDir = join(hostHome, ".agents");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(geminiDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });

    const { claudeBin, codexBin, geminiBin } = await createFakeAccountClis(
      join(tempDir, "bin"),
      join(tempDir, "logs"),
    );

    const config = DaemonConfigSchema.parse({
      providers: {
        claude: { command: claudeBin },
        codex: { command: codexBin },
        gemini: { command: geminiBin },
      },
    });

    manager = await AccountManager.create({
      homeDir: gomsoonHome,
      getConfig: () => config,
      baseEnv: {
        PATH: process.env.PATH,
        FAKE_HANG: "1",
        FAKE_CODEX_DEVICE_404: "1",
      },
      roots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
    });

    // 1. Cancel kills hanging login process and deletes temp isolated dir & account
    const cancelSess = await manager.startOnboarding({
      provider: "claude",
      label: "Cancelled Account",
    });
    await waitFor(() => manager!.getOnboardingSession(cancelSess.sessionId)?.authUrl);
    const cancelDir = manager.getIsolatedAccountDir("claude", cancelSess.accountId);
    const cancelled = await manager.cancelOnboarding(cancelSess.sessionId);
    expect(cancelled.status).toBe("cancelled");
    expect(manager.getAccount("claude", cancelSess.accountId)).toBeUndefined();
    await expect(lstat(cancelDir)).rejects.toThrow();

    // 2. Timeout kills hanging login process and deletes temp isolated dir & account
    const timeoutSess = await manager.startOnboarding({
      provider: "claude",
      label: "Timed Out Account",
      timeoutMs: 250,
    });
    const timedOut = await waitFor(() => {
      const s = manager!.getOnboardingSession(timeoutSess.sessionId);
      return s?.status === "timed_out" ? s : undefined;
    });
    expect(timedOut.status).toBe("timed_out");
    expect(manager.getAccount("claude", timeoutSess.accountId)).toBeUndefined();
    await expect(
      lstat(manager.getIsolatedAccountDir("claude", timeoutSess.accountId)),
    ).rejects.toThrow();

    // 3. Codex device-auth HTTP 404 surfaces actionable fallback message and cleans up
    const codex404 = await manager.startOnboarding({
      provider: "codex",
      label: "Codex Device 404",
      mode: "device_auth",
    });
    const failed404 = await waitFor(() => {
      const s = manager!.getOnboardingSession(codex404.sessionId);
      return s?.status === "failed" ? s : undefined;
    });
    expect(failed404.error).toMatch(/404|device auth/i);
    expect(manager.getAccount("codex", codex404.accountId)).toBeUndefined();
  });

  it("completes Gemini PTY onboarding when CLI stays in interactive REPL, kills SIGTERM-ignoring PTY children, and preserves ready status on cancelled reauth", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-acc-edge-"));
    const gomsoonHome = join(tempDir, "gomsoon");
    const hostHome = join(tempDir, "host-home");
    const claudeDir = join(hostHome, ".claude");
    const codexDir = join(hostHome, ".codex");
    const geminiDir = join(hostHome, ".gemini");
    const agentsDir = join(hostHome, ".agents");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(geminiDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });
    await writeFile(join(claudeDir, ".fake-auth.json"), JSON.stringify({ email: "ready@claude.ai" }), "utf8");

    const { claudeBin, codexBin } = await createFakeAccountClis(
      join(tempDir, "bin"),
      join(tempDir, "logs"),
    );

    // Fake Gemini CLI that writes credentials after receiving code and STAYS ALIVE (interactive REPL)
    const replGeminiBin = await makeExecutable(
      join(tempDir, "bin", "fake-gemini-repl"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const geminiHome = process.env.GEMINI_CLI_HOME;
process.stdout.write("Open https://accounts.google.com/o/oauth2/v2/auth?scope=gemini\\n");
process.stdout.write("Enter authorization code:\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "repl-code") {
    const dir = path.join(geminiHome, ".gemini");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "oauth_creds.json"), JSON.stringify({ access_token: "gem-repl-tok" }), "utf8");
    fs.writeFileSync(path.join(dir, "google_accounts.json"), JSON.stringify({ active: "repl@gmail.com" }), "utf8");
    process.stdout.write("Welcome to Gemini REPL> \\n");
    // Stay open like real Gemini CLI REPL!
    setInterval(() => {}, 10000);
  }
});
`,
    );

    const config = DaemonConfigSchema.parse({
      providers: {
        claude: { command: claudeBin },
        codex: { command: codexBin },
        gemini: { command: replGeminiBin },
      },
    });

    manager = await AccountManager.create({
      homeDir: gomsoonHome,
      getConfig: () => config,
      baseEnv: {
        PATH: process.env.PATH,
        DEFAULT_CLAUDE_DIR: claudeDir,
        FAKE_HANG: "1",
        FAKE_IGNORE_SIGTERM: "1",
      },
      roots: { homeDir: hostHome, claudeDir, codexDir, geminiDir, agentsDir },
    });

    // 1. Gemini REPL stays open after writing credentials, yet onboarding verifies & completes quickly
    const gemSess = await manager.startOnboarding({
      provider: "gemini",
      label: "Gemini REPL",
      timeoutMs: 3000,
    });
    await waitFor(() => {
      const s = manager!.getOnboardingSession(gemSess.sessionId);
      return s?.authUrl && s.awaitingCodeInput ? s : undefined;
    });
    await manager.submitOnboardingInput(gemSess.sessionId, "repl-code");
    const gemDone = await waitFor(() => {
      const s = manager!.getOnboardingSession(gemSess.sessionId);
      return s?.status === "succeeded" ? s : undefined;
    }, 3000);
    expect(manager.getAccount("gemini", gemDone.accountId)?.status).toBe("ready");
    expect(manager.getAccount("gemini", gemDone.accountId)?.accountHint).toBe("repl@gmail.com");

    // 2. Cancelling a SIGTERM-ignoring Claude login actually kills the child process (no orphan!)
    const hangSess = await manager.startOnboarding({
      provider: "claude",
      label: "Stubborn Process",
    });
    const hangDir = manager.getIsolatedAccountDir("claude", hangSess.accountId);
    const pidText = await waitFor(async () => {
      try {
        return (await readFile(join(hangDir, "login.pid"), "utf8")).trim();
      } catch {
        return undefined;
      }
    }).catch(() => undefined);
    // Read pid synchronously via polling
    let childPid: number | undefined;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !childPid) {
      try {
        const raw = (await readFile(join(hangDir, "login.pid"), "utf8")).trim();
        if (raw) childPid = Number(raw);
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    expect(childPid).toBeGreaterThan(0);
    await manager.cancelOnboarding(hangSess.sessionId);
    // Wait briefly and verify child process is truly dead (ESRCH)
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(childPid!, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          alive = false;
          break;
        }
      }
    }
    expect(alive).toBe(false);
    void pidText;

    // 3. Cancelling reauth on an already-ready account preserves its "ready" status
    const defaultClaude = manager.getState().providers.claude.accounts[0]!;
    expect(defaultClaude.status).toBe("ready");
    const reauthSess = await manager.startReauth("claude", defaultClaude.id);
    await manager.cancelOnboarding(reauthSess.sessionId);
    expect(manager.getAccount("claude", defaultClaude.id)?.status).toBe("ready");

    // 4. Gemini reauth does NOT falsely succeed on stale pre-existing oauth_creds.json,
    //    and succeeds once credentials actually change; also verifies 350+ char OAuth URL
    //    is not truncated by 80-col PTY wrap and submitted PKCE code never leaks in promptMessage.
    const longUrlQuery = "x".repeat(320);
    const geminiReauthBin = await makeExecutable(
      join(tempDir, "bin", "fake-gemini-reauth"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const geminiHome = process.env.GEMINI_CLI_HOME;
process.stdout.write("Open https://accounts.google.com/o/oauth2/v2/auth?state=${longUrlQuery}\\n");
process.stdout.write("Enter authorization code: ");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "super-secret-pkce-999") {
    const dir = path.join(geminiHome, ".gemini");
    fs.writeFileSync(path.join(dir, "oauth_creds.json"), JSON.stringify({ access_token: "refreshed-tok-2" }), "utf8");
    fs.writeFileSync(path.join(dir, "google_accounts.json"), JSON.stringify({ active: "refreshed@gmail.com" }), "utf8");
    setInterval(() => {}, 10000);
  }
});
`,
    );
    config.providers.gemini = {
      command: geminiReauthBin,
      env: {},
      unsetEnv: [],
      enabled: true,
      additionalModels: [],
    };
    const reauthGemSess = await manager.startReauth("gemini", gemDone.accountId, {
      mode: "manual_code",
      timeoutMs: 3000,
    });
    // Wait >250ms: must STILL be awaiting_user (not falsely succeeded on old oauth_creds.json!)
    await waitFor(() => {
      const s = manager!.getOnboardingSession(reauthGemSess.sessionId);
      return s?.authUrl && s.awaitingCodeInput ? s : undefined;
    });
    await new Promise((r) => setTimeout(r, 250));
    const midSession = manager.getOnboardingSession(reauthGemSess.sessionId)!;
    expect(midSession.status).toBe("awaiting_user");
    expect(midSession.authUrl).toBe(
      `https://accounts.google.com/o/oauth2/v2/auth?state=${longUrlQuery}`,
    );

    await manager.submitOnboardingInput(reauthGemSess.sessionId, "super-secret-pkce-999");
    const reauthGemDone = await waitFor(() => {
      const s = manager!.getOnboardingSession(reauthGemSess.sessionId);
      return s?.status === "succeeded" ? s : undefined;
    }, 3000);
    expect(reauthGemDone.promptMessage).toBeNull();
    expect(JSON.stringify(reauthGemDone)).not.toContain("super-secret-pkce-999");
    expect(manager.getAccount("gemini", gemDone.accountId)?.accountHint).toBe(
      "refreshed@gmail.com",
    );
  });

  it("marks a newly added Antigravity account reauth_required when login succeeds but usage fails eligibility", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-acc-agy-elig-"));
    const gomsoonHome = join(tempDir, "gomsoon");
    const hostHome = join(tempDir, "host-home");
    const agyBin = join(tempDir, "fake-agy");
    await writeFile(
      agyBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--login")) {
  console.log("Open https://accounts.google.com/o/oauth2/v2/auth?state=test");
  process.exit(0);
}
if (args.includes("login") && args.includes("--status")) {
  console.log("Signed in as bear@example.com (Google OAuth).");
  process.exit(0);
}
if (args.includes("usage") && args.includes("--json")) {
  console.error("Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\\nhttps://accounts.google.com/v3/signin/continue?plt=SECRET");
  process.exit(1);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const config = DaemonConfigSchema.parse({
      providers: {
        antigravity: { command: agyBin },
      },
    });
    manager = await AccountManager.create({
      homeDir: gomsoonHome,
      getConfig: () => config,
      baseEnv: { PATH: process.env.PATH },
      roots: {
        homeDir: hostHome,
        claudeDir: join(hostHome, ".claude"),
        codexDir: join(hostHome, ".codex"),
        geminiDir: join(hostHome, ".gemini"),
        agentsDir: join(hostHome, ".agents"),
      },
    });

    const session = await manager.startOnboarding({
      provider: "antigravity",
      label: "bear",
      timeoutMs: 5000,
    });
    const done = await waitFor(() => {
      const s = manager!.getOnboardingSession(session.sessionId);
      return s && (s.status === "succeeded" || s.status === "failed" || s.status === "timed_out" || s.status === "cancelled")
        ? s
        : undefined;
    }, 5000);
    expect(done.status).toBe("succeeded");
    const saved = manager.getAccount("antigravity", done.accountId);
    expect(saved).toMatchObject({
      label: "bear",
      accountHint: "bear@example.com",
      status: "reauth_required",
      lastError: "Verify your account to continue.",
    });

    // Transient non-verification usage error must keep the account ready.
    const transientBin = join(tempDir, "fake-agy-transient");
    await writeFile(
      transientBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--login")) {
  console.log("Open https://accounts.google.com/o/oauth2/v2/auth?state=test2");
  process.exit(0);
}
if (args.includes("login") && args.includes("--status")) {
  console.log("Signed in as ok@example.com (Google OAuth).");
  process.exit(0);
}
if (args.includes("usage") && args.includes("--json")) {
  console.error("Error: temporary network timeout");
  process.exit(1);
}
process.exit(0);
`,
      { mode: 0o755 },
    );
    config.providers.antigravity = {
      command: transientBin,
      env: {},
      unsetEnv: [],
      enabled: true,
      additionalModels: [],
    };
    const okSession = await manager.startOnboarding({
      provider: "antigravity",
      label: "ok",
      timeoutMs: 5000,
    });
    const okDone = await waitFor(() => {
      const s = manager!.getOnboardingSession(okSession.sessionId);
      return s && (s.status === "succeeded" || s.status === "failed" || s.status === "timed_out" || s.status === "cancelled")
        ? s
        : undefined;
    }, 5000);
    expect(okDone.status).toBe("succeeded");
    expect(manager.getAccount("antigravity", okDone.accountId)).toMatchObject({
      label: "ok",
      accountHint: "ok@example.com",
      status: "ready",
      lastError: null,
    });
  });
});
