import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AccountKind, DaemonConfig, ProviderId } from "@gomsoon/protocol";
import { redactSecrets } from "../providers/errors.js";
import {
  collectProviderSecretValues,
  createProviderEnv,
  isRecord,
  resolveExecutablePath,
  resolveProviderCommand,
} from "../providers/launch-config.js";
import {
  agyAcpArgs,
  formatAgyVerificationError,
  isAgyVerificationRequired,
} from "../providers/antigravity.js";
import { buildAccountLaunchOverride } from "./env-hygiene.js";
import type { AccountRoots } from "./isolation.js";

const DEFAULT_AUTH_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_LOGOUT_TIMEOUT_MS = 10_000;
const KEYCHAIN_METADATA_PROBE_TIMEOUT_MS = 1_000;
const MAX_CAPTURE_BYTES = 64 * 1024;
const EXIT_DRAIN_MS = 100;

export interface AuthProbeResult {
  authenticated: boolean;
  accountHint: string | null;
  reauthRequired?: boolean;
  error?: string;
}

export interface LogoutResult {
  attempted: boolean;
  ok: boolean;
  error?: string;
}

export interface GeminiCredentialsFingerprint {
  tokensHash: string;
  accountsHash: string;
}

interface CommandCaptureResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

// Strip runtime protocol-server flags (app-server, --acp, --experimental-acp) from custom
// command prefixes before invoking auth/login/logout CLI subcommands.
export function stripRuntimeSubcommandArgs(prefixArgs: readonly string[]): string[] {
  return prefixArgs.filter(
    (arg) => arg !== "app-server" && arg !== "--acp" && arg !== "--experimental-acp",
  );
}

const REDACTION_RULES: ReadonlyArray<{
  pattern: RegExp;
  replace: (...args: unknown[]) => string;
}> = [
  {
    pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
    replace: () => "[REDACTED]",
  },
  {
    pattern: /:\/\/[^/\s@]+@/g,
    replace: () => "://[REDACTED]@",
  },
  {
    pattern:
      /([?&](?:code|access_token|refresh_token|id_token|token|client_secret|state)=)([^&\s"'<>]+)/gi,
    replace: (_match, prefix) => `${String(prefix)}[REDACTED]`,
  },
  {
    pattern:
      /\b(?:sk-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]{10,}|4\/0[A-Za-z0-9._~+/-]{10,}|1\/\/0[A-Za-z0-9._~+/-]{10,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})/g,
    replace: () => "[REDACTED]",
  },
  {
    pattern:
      /("(?:access_token|refresh_token|id_token|client_secret|authorization_code|token)"\s*:\s*")([^"]+)(")/gi,
    replace: (_match, prefix, _val, suffix) => `${String(prefix)}[REDACTED]${String(suffix)}`,
  },
];

export function redactOnboardingText(
  text: string,
  extraSecrets: readonly string[] = [],
): string {
  let out = redactSecrets(text, extraSecrets);
  for (const rule of REDACTION_RULES) {
    out = out.replace(rule.pattern, rule.replace as (substring: string, ...args: unknown[]) => string);
  }
  return out;
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // fall through
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // ignore
  }
}

function runCommandCapture(options: {
  command: string;
  args: string[];
  input?: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<CommandCaptureResult> {
  return new Promise((resolvePromise) => {
    if (options.signal?.aborted) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: true,
      });
      return;
    }

    const detached = process.platform !== "win32";
    const child = spawn(options.command, options.args, {
      env: options.env,
      shell: false,
      detached,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const killChild = () => {
      signalProcessGroup(child.pid, "SIGTERM");
      if (!hardKillTimer) {
        hardKillTimer = setTimeout(() => {
          signalProcessGroup(child.pid, "SIGKILL");
        }, 300);
        hardKillTimer.unref();
      }
    };

    const onAbort = () => {
      timedOut = true;
      killChild();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (result: CommandCaptureResult, forceKillGroup = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (drainTimer) clearTimeout(drainTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (forceKillGroup || result.timedOut) {
        signalProcessGroup(child.pid, "SIGKILL");
      }
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout = (stdout + chunk).slice(0, MAX_CAPTURE_BYTES);
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr = (stderr + chunk).slice(0, MAX_CAPTURE_BYTES);
      }
    });

    child.once("error", (err) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        spawnError: err.message,
      });
    });

    child.once("exit", (code) => {
      // Prevent hanging if a grandchild inherited stdout/stderr pipes, and SIGKILL any
      // surviving grandchildren in the detached process group once the drain window elapses.
      drainTimer = setTimeout(() => {
        try {
          child.stdout.destroy();
        } catch {
          // ignore
        }
        try {
          child.stderr.destroy();
        } catch {
          // ignore
        }
        finish(
          {
            exitCode: code,
            stdout,
            stderr,
            timedOut,
          },
          true,
        );
      }, EXIT_DRAIN_MS);
      drainTimer.unref();
    });

    child.once("close", (code) => {
      finish({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasNonEmptyTokenField(record: Record<string, unknown>): boolean {
  for (const key of ["access_token", "refresh_token", "id_token", "token"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function hasValidEncryptedGeminiCreds(record: Record<string, unknown>): boolean {
  if (hasNonEmptyTokenField(record)) {
    return true;
  }
  const hasCryptoFields =
    (typeof record["ciphertext"] === "string" && record["ciphertext"].trim().length > 0) ||
    (typeof record["encrypted"] === "string" && record["encrypted"].trim().length > 0) ||
    (typeof record["iv"] === "string" &&
      record["iv"].trim().length > 0 &&
      typeof record["data"] === "string" &&
      record["data"].trim().length > 0);
  if (hasCryptoFields) {
    return true;
  }
  return Object.values(record).some(
    (entry) => isRecord(entry) && hasNonEmptyTokenField(entry),
  );
}

/**
 * Checks macOS Keychain metadata ONLY (`-g`/`-w` intentionally omitted so Keychain never reads
 * secret bytes or displays an ACL prompt) for the default host Gemini CLI OAuth entry.
 */
async function probeMacOsDefaultGeminiKeychainMetadata(
  signal?: AbortSignal,
): Promise<{ exists: boolean; mdat: string | null }> {
  if (process.platform !== "darwin") {
    return { exists: false, mdat: null };
  }
  const result = await runCommandCapture({
    command: "/usr/bin/security",
    args: ["find-generic-password", "-s", "gemini-cli-oauth"],
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: KEYCHAIN_METADATA_PROBE_TIMEOUT_MS,
    signal,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    return { exists: false, mdat: null };
  }
  const mdatMatch = /"mdat"<timedate>=([^\r\n]+)/.exec(result.stdout);
  return {
    exists: true,
    mdat: mdatMatch?.[1]?.trim() ?? result.stdout.trim(),
  };
}

function isRealHostDefaultGeminiDir(geminiConfigDir: string): boolean {
  return resolve(geminiConfigDir) === resolve(join(homedir(), ".gemini"));
}

/**
 * Returns separate SHA-256 fingerprints for Gemini token files vs `google_accounts.json`
 * (plus macOS Keychain `mdat` for real host default_cli when applicable) so re-auth strictly
 * requires token credentials to change before marking success.
 */
export async function snapshotGeminiCredentialsFingerprint(
  geminiConfigDir: string,
  options: { includeMacOsKeychain?: boolean; signal?: AbortSignal } = {},
): Promise<GeminiCredentialsFingerprint> {
  const tokenHash = createHash("sha256");
  for (const filename of ["oauth_creds.json", "gemini-credentials.json"]) {
    tokenHash.update(filename);
    tokenHash.update("\0");
    try {
      const content = await readFile(join(geminiConfigDir, filename), "utf8");
      tokenHash.update(content);
    } catch {
      tokenHash.update("<missing>");
    }
    tokenHash.update("\0");
  }
  if (options.includeMacOsKeychain && isRealHostDefaultGeminiDir(geminiConfigDir)) {
    const kc = await probeMacOsDefaultGeminiKeychainMetadata(options.signal);
    tokenHash.update("keychain\0");
    tokenHash.update(kc.exists ? (kc.mdat ?? "exists") : "<missing>");
  }

  const accountsHash = createHash("sha256");
  try {
    const content = await readFile(join(geminiConfigDir, "google_accounts.json"), "utf8");
    accountsHash.update(content);
  } catch {
    accountsHash.update("<missing>");
  }

  return {
    tokensHash: tokenHash.digest("hex"),
    accountsHash: accountsHash.digest("hex"),
  };
}

export async function verifyGeminiCredentialFiles(
  geminiConfigDir: string,
  options: { allowMacOsKeychainDefault?: boolean; signal?: AbortSignal } = {},
): Promise<AuthProbeResult> {
  if (!(await isExistingDirectory(geminiConfigDir))) {
    return { authenticated: false, accountHint: null };
  }

  const oauthCreds = await readJsonRecord(join(geminiConfigDir, "oauth_creds.json"));
  const encryptedCreds = await readJsonRecord(join(geminiConfigDir, "gemini-credentials.json"));
  const googleAccounts = await readJsonRecord(join(geminiConfigDir, "google_accounts.json"));

  // If google_accounts.json explicitly marks active as null or empty string, treat as logged out
  // even if stale oauth_creds.json remains on disk.
  if (googleAccounts !== null && "active" in googleAccounts) {
    const activeVal = googleAccounts["active"];
    if (activeVal === null || (typeof activeVal === "string" && activeVal.trim().length === 0)) {
      return { authenticated: false, accountHint: null };
    }
  }

  const activeEmail =
    typeof googleAccounts?.["active"] === "string" && googleAccounts["active"].trim().length > 0
      ? googleAccounts["active"].trim()
      : null;

  const hasValidOauthCreds = oauthCreds !== null && hasNonEmptyTokenField(oauthCreds);
  const hasValidEncryptedCreds =
    encryptedCreds !== null && hasValidEncryptedGeminiCreds(encryptedCreds);

  if (hasValidOauthCreds || hasValidEncryptedCreds) {
    return {
      authenticated: true,
      accountHint: activeEmail,
    };
  }

  // On macOS, default host Gemini CLI without GEMINI_FORCE_FILE_STORAGE=true stores OAuth tokens
  // in macOS Keychain ("gemini-cli-oauth") while recording `active` in `~/.gemini/google_accounts.json`.
  if (
    options.allowMacOsKeychainDefault &&
    activeEmail &&
    isRealHostDefaultGeminiDir(geminiConfigDir)
  ) {
    const kc = await probeMacOsDefaultGeminiKeychainMetadata(options.signal);
    if (kc.exists) {
      return {
        authenticated: true,
        accountHint: activeEmail,
      };
    }
  }

  return { authenticated: false, accountHint: null };
}

function parseJsonObjectFromOutput(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
        return isRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractEmailHint(text: string): string | null {
  const match = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.exec(text);
  return match ? match[0] : null;
}

function customDefaultDirIfNonHost(actualDir: string, hostRelativeLeaf: string): string | undefined {
  const realHostDefault = resolve(join(homedir(), hostRelativeLeaf));
  const resolvedActual = resolve(actualDir);
  return resolvedActual === realHostDefault ? undefined : resolvedActual;
}

const NON_OAUTH_CLAUDE_AUTH_METHODS = new Set([
  "api_key",
  "apikey",
  "apikeyhelper",
  "bedrock",
  "vertex",
  "foundry",
]);

export async function probeProviderAccountAuth(options: {
  provider: ProviderId;
  kind: AccountKind;
  config: DaemonConfig;
  roots: AccountRoots;
  isolatedDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<AuthProbeResult> {
  const { provider, kind, config, roots, isolatedDir } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_PROBE_TIMEOUT_MS;

  if (provider === "gemini") {
    if (kind === "isolated" && !isolatedDir) {
      return { authenticated: false, accountHint: null };
    }
    const geminiConfigDir =
      kind === "isolated"
        ? join(isolatedDir!, ".gemini")
        : roots.geminiDir;
    return verifyGeminiCredentialFiles(geminiConfigDir, {
      allowMacOsKeychainDefault: kind === "default_cli",
      signal: options.signal,
    });
  }

  if (kind === "default_cli") {
    const defaultDir = provider === "antigravity"
      ? join(roots.geminiDir, "antigravity-cli")
      : provider === "claude" ? roots.claudeDir : roots.codexDir;
    if (!(await isExistingDirectory(defaultDir))) {
      return { authenticated: false, accountHint: null };
    }
  } else if (!isolatedDir || !(await isExistingDirectory(isolatedDir))) {
    return { authenticated: false, accountHint: null };
  }

  const customDefaultDir =
    kind === "default_cli"
      ? provider === "antigravity"
        ? roots.homeDir
        : provider === "claude"
          ? customDefaultDirIfNonHost(roots.claudeDir, ".claude")
          : customDefaultDirIfNonHost(roots.codexDir, ".codex")
      : undefined;

  const accountOverride = buildAccountLaunchOverride({
    accountId: kind === "default_cli" ? `default-${provider}` : "probe",
    provider,
    kind,
    isolatedDir,
    customDefaultDir,
  });

  const env = createProviderEnv(provider, config, {
    baseEnv: options.baseEnv,
    account: accountOverride,
  });
  const resolvedCommand = resolveProviderCommand(provider, config);
  const binaryPath = await resolveExecutablePath(resolvedCommand.binary, env);
  if (!binaryPath) {
    return { authenticated: false, accountHint: null };
  }
  const cleanPrefixArgs = stripRuntimeSubcommandArgs(resolvedCommand.prefixArgs);

  if (provider === "antigravity") {
    const result = await runCommandCapture({
      command: binaryPath,
      args: [...cleanPrefixArgs, "--no-server", "login", "--status"],
      env: { ...env, HOME: isolatedDir ?? roots.homeDir },
      timeoutMs,
      signal: options.signal,
    });
    const status = result.stdout + "\n" + result.stderr;
    const authenticated =
      result.exitCode === 0 && !result.timedOut && /signed in as .+\(Google OAuth\)/i.test(status);
    if (!authenticated) {
      return { authenticated: false, accountHint: null };
    }
    const accountHint = extractEmailHint(status);
    const usageResult = await runCommandCapture({
      command: binaryPath,
      args: [...cleanPrefixArgs, "--no-server", "usage", "--json"],
      env: { ...env, HOME: isolatedDir ?? roots.homeDir },
      timeoutMs: Math.max(timeoutMs, 10_000),
      signal: options.signal,
    });
    const usageText = usageResult.stdout + "\n" + usageResult.stderr;
    if (usageResult.exitCode !== 0 && isAgyVerificationRequired(usageText)) {
      return {
        authenticated: true,
        accountHint,
        reauthRequired: true,
        error: formatAgyVerificationError(usageText),
      };
    }
    return { authenticated: true, accountHint };
  }

  if (provider === "claude") {
    const result = await runCommandCapture({
      command: binaryPath,
      args: [...cleanPrefixArgs, "auth", "status", "--json"],
      env,
      timeoutMs,
      signal: options.signal,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      return { authenticated: false, accountHint: null };
    }
    const parsed = parseJsonObjectFromOutput(result.stdout);
    if (!parsed || parsed["loggedIn"] !== true) {
      return { authenticated: false, accountHint: null };
    }
    if (
      typeof parsed["authMethod"] === "string" &&
      NON_OAUTH_CLAUDE_AUTH_METHODS.has(parsed["authMethod"].toLowerCase())
    ) {
      return { authenticated: false, accountHint: null };
    }
    const email =
      typeof parsed["email"] === "string" && parsed["email"].trim().length > 0
        ? parsed["email"].trim()
        : null;
    return { authenticated: true, accountHint: email };
  }

  // Codex: `codex login status` reports authentication on stdout/stderr + exit code 0.
  // Exclude API-key logins since multi-account v0.1 targets OAuth subscriptions only.
  const result = await runCommandCapture({
    command: binaryPath,
    args: [...cleanPrefixArgs, "login", "status"],
    env,
    timeoutMs,
    signal: options.signal,
  });
  const combined = `${result.stdout}\n${result.stderr}`.trim();
  if (
    result.exitCode !== 0 ||
    result.timedOut ||
    combined.length === 0 ||
    /\bnot\s+logged\s+in\b/i.test(combined) ||
    /\blogged\s+in\s+using\s+(?:an?\s+)?api[\s_-]?key\b/i.test(combined)
  ) {
    return { authenticated: false, accountHint: null };
  }
  return {
    authenticated: true,
    accountHint: extractEmailHint(combined),
  };
}

export async function runIsolatedProviderLogout(options: {
  provider: ProviderId;
  accountId: string;
  isolatedDir: string;
  config: DaemonConfig;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<LogoutResult> {
  const { provider, accountId, isolatedDir, config } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS;

  if (provider === "gemini") {
    const geminiDir = join(isolatedDir, ".gemini");
    const files = ["oauth_creds.json", "gemini-credentials.json", "google_accounts.json"];
    await Promise.all(
      files.map((file) => rm(join(geminiDir, file), { force: true }).catch(() => {})),
    );
    return { attempted: true, ok: true };
  }

  const accountOverride = buildAccountLaunchOverride({
    accountId,
    provider,
    kind: "isolated",
    isolatedDir,
  });
  const env = createProviderEnv(provider, config, {
    baseEnv: options.baseEnv,
    account: accountOverride,
  });

  const resolvedCommand = resolveProviderCommand(provider, config);
  const binaryPath = await resolveExecutablePath(resolvedCommand.binary, env);
  if (!binaryPath) {
    return {
      attempted: false,
      ok: false,
      error: `Executable '${resolvedCommand.binary}' not found for logout`,
    };
  }
  const cleanPrefixArgs = stripRuntimeSubcommandArgs(resolvedCommand.prefixArgs);

  if (provider === "antigravity") {
    // Use only the account-scoped ACP server. Never log out the user's default CLI.
    const root = join(isolatedDir, ".gemini");
    for (const dir of [root, join(root, "antigravity-cli"), join(root, "config")]) {
      if (!(await lstat(dir).catch(() => null))?.isDirectory()) {
        return { attempted: false, ok: false, error: "No private Antigravity folder for logout" };
      }
    }
    const result = await runCommandCapture({
      command: binaryPath,
      args: [...cleanPrefixArgs, ...agyAcpArgs(accountOverride)],
      env: { ...env, HOME: isolatedDir },
      input: [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
        { jsonrpc: "2.0", id: 2, method: "logout", params: {} },
      ].map((message) => JSON.stringify(message) + "\n").join(""),
      timeoutMs,
      signal: options.signal,
    });
    const ok = result.exitCode === 0 && !result.timedOut && result.stdout.split("\n").some((line) => {
      const reply = parseJsonObjectFromOutput(line);
      return reply?.["id"] === 2 && "result" in reply && !reply["error"];
    });
    return ok ? { attempted: true, ok } : { attempted: true, ok, error: "Antigravity logout failed" };
  }

  const logoutArgs =
    provider === "claude"
      ? [...cleanPrefixArgs, "auth", "logout"]
      : [...cleanPrefixArgs, "logout"];

  const result = await runCommandCapture({
    command: binaryPath,
    args: logoutArgs,
    env,
    timeoutMs,
    signal: options.signal,
  });

  const secretValues = collectProviderSecretValues(provider, config, options.baseEnv);

  if (result.spawnError) {
    return {
      attempted: true,
      ok: false,
      error: redactOnboardingText(result.spawnError, secretValues),
    };
  }
  if (result.timedOut) {
    return { attempted: true, ok: false, error: `Logout timed out after ${timeoutMs}ms` };
  }
  if (result.exitCode !== 0) {
    const detail = redactOnboardingText((result.stderr || result.stdout).trim(), secretValues);
    return {
      attempted: true,
      ok: false,
      error: detail || `Logout exited with code ${result.exitCode}`,
    };
  }

  return { attempted: true, ok: true };
}
