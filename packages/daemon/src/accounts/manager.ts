import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path, { isAbsolute, join, resolve } from "node:path";
import {
  ACCOUNT_ID_PATTERN,
  AccountOnboardingSessionSchema,
  AccountsStateSchema,
  PROVIDER_IDS,
  SUPPORTED_OAUTH_LOGIN_MODES,
  ProviderAccountPolicySchema,
  ProviderAccountSchema,
  ReorderProviderAccountsRequestSchema,
  SetWorkspaceAccountOrderRequestSchema,
  StartAccountOnboardingRequestSchema,
  SubmitAccountOnboardingInputRequestSchema,
  UpdateProviderAccountPatchSchema,
  UpdateProviderAccountPolicyPatchSchema,
  WorkspaceAccountOrderKeySchema,
  isSupportedOAuthLoginMode,
  type AccountKind,
  type AccountOnboardingSession,
  type AccountStatus,
  type AccountsState,
  type DaemonConfig,
  type OAuthLoginMode,
  type ProviderAccount,
  type ProviderAccountPolicy,
  type ProviderId,
  type RemoveProviderAccountResponse,
  type StartAccountOnboardingRequest,
  type UpdateProviderAccountPatch,
  type UpdateProviderAccountPolicyPatch,
} from "@gomsoon/protocol";
import { parseJsonFile } from "../json-file.js";
import {
  collectProviderSecretValues,
  createProviderEnv,
  isRecord,
  resolveExecutablePath,
  resolveProviderCommand,
} from "../providers/launch-config.js";
import { agyAcpArgs, DEFAULT_AGY_VERIFICATION_ERROR } from "../providers/antigravity.js";
import type { ProviderAccountLaunchOverride } from "../providers/types.js";
import {
  probeProviderAccountAuth,
  redactOnboardingText,
  runIsolatedProviderLogout,
  snapshotGeminiCredentialsFingerprint,
  stripRuntimeSubcommandArgs,
  verifyGeminiCredentialFiles,
  type GeminiCredentialsFingerprint,
} from "./discovery.js";
import { buildAccountLaunchOverride } from "./env-hygiene.js";
import {
  assertValidAccountId,
  ensureIsolatedAccountDir,
  formatSignInCommand,
  getIsolatedAccountPath,
  resolveAccountRoots,
  syncIsolatedAccountConfig,
  writeTextAtomicDurable,
  type AccountRoots,
} from "./isolation.js";
import {
  spawnInteractiveProcess,
  stripAnsi,
  type InteractiveProcessHandle,
} from "./pty-runner.js";

const DEFAULT_ONBOARDING_TIMEOUT_MS = 300_000;
const MAX_ONBOARDING_OUTPUT_BYTES = 64 * 1024;
const MAX_CONCURRENT_ONBOARDING_SESSIONS = 8;
const MAX_RETAINED_FINISHED_SESSIONS = 32;
const FINISHED_SESSION_TTL_MS = 10 * 60 * 1000;
const GEMINI_CRED_SETTLE_MS = 200;
const DISPOSE_LOGOUT_TIMEOUT_MS = 2_500;

const DEFAULT_LABELS: Readonly<Record<ProviderId, string>> = {
  claude: "Claude Default",
  codex: "Codex Default",
  antigravity: "Antigravity Default",
  gemini: "Gemini Default",
};

const PROVIDER_DISPLAY_PREFIX: Readonly<Record<ProviderId, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini",
};

export class AccountNotFoundError extends Error {
  constructor(provider: ProviderId, accountId: string) {
    super(`Account '${accountId}' not found for provider '${provider}'`);
    this.name = "AccountNotFoundError";
  }
}

export class AccountValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountValidationError";
  }
}

export class AccountConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountConflictError";
  }
}

export class OnboardingSessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Onboarding session '${sessionId}' not found`);
    this.name = "OnboardingSessionNotFoundError";
  }
}

export type RemoveAccountResult = RemoveProviderAccountResponse;

export interface AccountManagerOptions {
  homeDir: string;
  getConfig: () => DaemonConfig;
  baseEnv?: NodeJS.ProcessEnv;
  roots?: Partial<AccountRoots>;
  autoDiscoverOnStart?: boolean;
  onAccountsChanged?: (state: AccountsState) => void;
  onAuthSessionChanged?: (session: AccountOnboardingSession) => void;
}

interface PersistedAccountsDocument {
  version: number;
  providers: AccountsState["providers"];
  unlinkedDefaultProviders: ProviderId[];
  pendingOnboardingAccountIds: string[];
  updatedAt?: string;
}

interface ActiveOnboardingRecord {
  session: AccountOnboardingSession;
  handle: InteractiveProcessHandle | null;
  spawnAbortController: AbortController;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  geminiPollTimer: ReturnType<typeof setInterval> | null;
  outputBuffer: string;
  ansiCarry: string;
  submittedSecrets: string[];
  inputSubmitted: boolean;
  previousStatus: AccountStatus;
  isolatedDir?: string;
  finished: boolean;
  finishedAtMs: number | null;
  cancelRequested: boolean;
  cancelReason: string | null;
  skipAccountCleanup: boolean;
  logoutSignal: AbortSignal | null;
  timedOut: boolean;
  geminiVerifiedEarly: boolean;
  geminiInitialFingerprint: GeminiCredentialsFingerprint | null;
  geminiFirstDetectedAtMs: number | null;
  finalizePromise: Promise<void> | null;
}

// Exclude ASCII control chars (including ESC \x1b) so partial ANSI tails never contaminate URLs.
const URL_GLOBAL_RE = /https?:\/\/[^\s\x00-\x1f\x7f<>"')\]}]+/gi;
const AUTH_URL_HINT_RE = /(?:oauth|authorize|login|auth\.|accounts\.google\.com|device|signin)/i;
const SENSITIVE_CALLBACK_QUERY_KEYS = new Set([
  "code",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "authorization_code",
  "client_secret",
]);
const DEVICE_CODE_LABELED_RE =
  /(?:enter\s+code|user\s+code|device\s+code|verification\s+code|code)\s*[:\-]?\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/i;
const DEVICE_CODE_BARE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/;
// Captures ONLY the prompt phrase (up to ":" or end of phrase), never echoed user input after ":".
const CODE_INPUT_PROMPT_RE =
  /((?:paste|enter)\s+(?:the\s+)?(?:authorization|auth|verification|pkce|login)?\s*code(?:\s+if\s+prompted)?\s*:?)(?![\t ]*[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b)/i;
const CODEX_DEVICE_404_RE =
  /\b404\b|device\s+auth(?:entication)?\s+(?:is\s+)?(?:not\s+enabled|disabled|unavailable)/i;
const TRAILING_PARTIAL_ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/;

function trimTrailingUrlPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?]+$/, "");
}

function isSafeAuthInitiationUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    // Never surface loopback OAuth callback URLs (which carry ?code=...) as authUrl.
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return false;
    }
    const isOAuthAuthInitiation =
      parsed.searchParams.get("response_type") === "code" ||
      parsed.searchParams.has("code_challenge");
    for (const [key, val] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (!SENSITIVE_CALLBACK_QUERY_KEYS.has(lower)) continue;
      // Claude Code's real OAuth initiation URL includes `?code=true&response_type=code&code_challenge=...`.
      // Allow boolean `code=true|false` flags on non-loopback OAuth initiation URLs while rejecting
      // actual authorization codes or tokens.
      if (
        lower === "code" &&
        isOAuthAuthInitiation &&
        (val === "true" || val === "false")
      ) {
        continue;
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function splitAnsiSafeChunk(
  carry: string,
  chunk: string,
): { cleanText: string; nextCarry: string } {
  const combined = carry + chunk;
  const match = TRAILING_PARTIAL_ANSI_RE.exec(combined);
  if (match && match[0].length > 0 && match[0].length < 64) {
    const completePart = combined.slice(0, match.index);
    return {
      cleanText: stripAnsi(completePart),
      nextCarry: match[0],
    };
  }
  return {
    cleanText: stripAnsi(combined),
    nextCarry: "",
  };
}

function extractSecretFragments(input: string): string[] {
  const out = new Set<string>();
  const trimmed = input.trim();
  if (trimmed.length >= 6) out.add(trimmed);
  try {
    const decoded = decodeURIComponent(trimmed);
    if (decoded.length >= 6) out.add(decoded);
  } catch {
    // ignore invalid URI encoding
  }
  for (const part of trimmed.split(/[#?&=/\s]+/)) {
    if (part.length >= 6) {
      out.add(part);
      try {
        const dec = decodeURIComponent(part);
        if (dec.length >= 6) out.add(dec);
      } catch {
        // ignore
      }
    }
  }
  return [...out];
}

function parseOnboardingOutputSignals(
  cleanText: string,
  provider: ProviderId,
  mode: OAuthLoginMode,
): {
  authUrl: string | null;
  deviceCode: string | null;
  awaitingCodeInput: boolean;
  promptMessage: string | null;
  codexDevice404: boolean;
} {
  const urlMatches = [...cleanText.matchAll(URL_GLOBAL_RE)];
  let authUrl: string | null = null;
  for (const match of urlMatches) {
    const candidate = trimTrailingUrlPunctuation(match[0]);
    if (provider === "antigravity" && !candidate.startsWith("https://accounts.google.com/")) continue;
    if (!isSafeAuthInitiationUrl(candidate)) {
      continue;
    }
    if (!authUrl || AUTH_URL_HINT_RE.test(candidate)) {
      authUrl = candidate;
      if (AUTH_URL_HINT_RE.test(candidate)) {
        break;
      }
    }
  }

  let deviceCode: string | null = null;
  if (mode === "device_auth") {
    const labeledCode = DEVICE_CODE_LABELED_RE.exec(cleanText);
    if (labeledCode?.[1]) {
      deviceCode = labeledCode[1].toUpperCase();
    } else {
      const bareCode = DEVICE_CODE_BARE_RE.exec(cleanText);
      if (bareCode?.[1]) {
        deviceCode = bareCode[1].toUpperCase();
      }
    }
  }

  // Device-auth is browser-polled and never accepts stdin code submission.
  let awaitingCodeInput = false;
  let promptMessage: string | null = null;
  if (mode !== "device_auth") {
    const promptMatch = CODE_INPUT_PROMPT_RE.exec(cleanText);
    awaitingCodeInput = mode === "manual_code" || Boolean(promptMatch);
    promptMessage = promptMatch?.[1] ? promptMatch[1].trim() : null;
  }

  const codexDevice404 =
    provider === "codex" && mode === "device_auth" && CODEX_DEVICE_404_RE.test(cleanText);

  return { authUrl, deviceCode, awaitingCodeInput, promptMessage, codexDevice404 };
}

function defaultAccountId(provider: ProviderId): string {
  return `default-${provider}`;
}

function accountKey(provider: ProviderId, accountId: string): string {
  return `${provider}:${accountId}`;
}

function getDefaultDirForProvider(roots: AccountRoots, provider: ProviderId): string {
  return provider === "claude"
    ? roots.claudeDir
    : provider === "codex"
      ? roots.codexDir
      : roots.geminiDir;
}

function customDefaultDirForProvider(roots: AccountRoots, provider: ProviderId): string | undefined {
  const hostLeaf =
    provider === "claude" ? ".claude" : provider === "codex" ? ".codex" : ".gemini";
  const actualDir = getDefaultDirForProvider(roots, provider);
  const hostDefault = resolve(join(homedir(), hostLeaf));
  const resolvedActual = resolve(actualDir);
  if (resolvedActual === hostDefault) {
    return undefined;
  }
  return provider === "gemini" || provider === "antigravity" ? resolve(roots.homeDir) : resolvedActual;
}

export class AccountManager {
  private readonly homeDir: string;
  private readonly accountsFilePath: string;
  private readonly accountsRootDir: string;
  private readonly getConfig: () => DaemonConfig;
  private readonly baseEnv: NodeJS.ProcessEnv | undefined;
  private readonly roots: AccountRoots;
  private readonly onAccountsChanged?: (state: AccountsState) => void;
  private readonly onAuthSessionChanged?: (session: AccountOnboardingSession) => void;
  private readonly stateListeners = new Set<() => void>();

  private state: AccountsState;
  private unlinkedDefaultProviders: Set<ProviderId>;
  private pendingOnboardingAccountIds: Set<string>;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly accountOpLocks = new Map<string, Promise<void>>();
  private readonly removingAccounts = new Set<string>();
  private readonly onboardingSessions = new Map<string, ActiveOnboardingRecord>();
  private readonly inFlightAccountAuth = new Set<string>();
  private readonly activeProbes = new Set<Promise<unknown>>();
  private reservedOnboardingSlots = 0;
  private readonly disposeController = new AbortController();
  private disposed = false;

  private constructor(
    options: AccountManagerOptions,
    accountsRootDir: string,
    initialState: AccountsState,
    unlinkedDefaults: ProviderId[],
    pendingOnboardingIds: string[],
  ) {
    this.homeDir = options.homeDir;
    this.accountsFilePath = join(options.homeDir, "accounts.json");
    this.accountsRootDir = accountsRootDir;
    this.getConfig = options.getConfig;
    this.baseEnv = options.baseEnv;
    this.roots = resolveAccountRoots(options.roots);
    this.onAccountsChanged = options.onAccountsChanged;
    this.onAuthSessionChanged = options.onAuthSessionChanged;
    this.state = AccountsStateSchema.parse({
      ...initialState,
      unlinkedDefaultProviders: unlinkedDefaults,
    });
    this.unlinkedDefaultProviders = new Set(unlinkedDefaults);
    this.pendingOnboardingAccountIds = new Set(pendingOnboardingIds);
  }

  static async create(options: AccountManagerOptions): Promise<AccountManager> {
    await mkdir(options.homeDir, { recursive: true });
    const realHomeDir = await realpath(options.homeDir);
    const rawAccountsRootDir = join(realHomeDir, "accounts");
    try {
      const existingRoot = await lstat(rawAccountsRootDir);
      if (existingRoot.isSymbolicLink() || !existingRoot.isDirectory()) {
        throw new Error(
          `Accounts root '${rawAccountsRootDir}' must be a real directory, not a symlink`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
      await mkdir(rawAccountsRootDir, { mode: 0o700 });
    }
    await chmod(rawAccountsRootDir, 0o700);
    const realAccountsRootDir = await realpath(rawAccountsRootDir);
    const relRoot = path.relative(realHomeDir, realAccountsRootDir);
    if (relRoot.startsWith("..") || isAbsolute(relRoot)) {
      throw new Error(`Accounts root '${realAccountsRootDir}' escapes homeDir`);
    }
    const filePath = join(options.homeDir, "accounts.json");

    let initialState = AccountsStateSchema.parse({});
    let unlinkedDefaults: ProviderId[] = [];
    let pendingOnboardingIds: string[] = [];
    let loadedFromDisk = false;

    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = parseJsonFile(raw, filePath);
      if (!isRecord(parsed)) {
        throw new Error(`Expected JSON object in ${filePath}`);
      }
      if (Array.isArray(parsed["unlinkedDefaultProviders"])) {
        unlinkedDefaults = parsed["unlinkedDefaultProviders"].filter(
          (p): p is ProviderId =>
            typeof p === "string" && (PROVIDER_IDS as readonly string[]).includes(p),
        );
      }
      if (Array.isArray(parsed["pendingOnboardingAccountIds"])) {
        pendingOnboardingIds = parsed["pendingOnboardingAccountIds"].filter(
          (id): id is string => typeof id === "string" && ACCOUNT_ID_PATTERN.test(id),
        );
      }
      initialState = AccountsStateSchema.parse({
        version: parsed["version"],
        providers: parsed["providers"],
        unlinkedDefaultProviders: unlinkedDefaults,
        updatedAt: parsed["updatedAt"],
      });
      loadedFromDisk = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const manager = new AccountManager(
      options,
      realAccountsRootDir,
      initialState,
      unlinkedDefaults,
      pendingOnboardingIds,
    );

    const dirsToSweep: Array<{ provider: ProviderId; accountId: string }> = [];
    await manager.enqueueTransaction(async (draft) => {
      let changed = !loadedFromDisk;
      const nowIso = new Date().toISOString();
      for (const provider of PROVIDER_IDS) {
        const pool = draft.state.providers[provider];
        const nextAccounts: ProviderAccount[] = [];
        for (const account of pool.accounts) {
          if (account.status === "authenticating") {
            if (account.kind === "isolated" && draft.pendingOnboarding.has(account.id)) {
              draft.pendingOnboarding.delete(account.id);
              dirsToSweep.push({ provider, accountId: account.id });
              changed = true;
              continue;
            }
            nextAccounts.push(
              ProviderAccountSchema.parse({
                ...account,
                status: "reauth_required",
                lastError: "Authentication was interrupted before completion",
                updatedAt: nowIso,
              }),
            );
            changed = true;
            continue;
          }
          nextAccounts.push(account);
        }
        pool.accounts = nextAccounts;
      }
      if (draft.pendingOnboarding.size > 0) {
        draft.pendingOnboarding.clear();
        changed = true;
      }
      return { changed, broadcast: false, value: changed };
    });

    for (const item of dirsToSweep) {
      await manager.safeRemoveIsolatedDir(item.provider, item.accountId, true).catch(() => {});
    }
    await manager.sweepOrphanIsolatedDirs();

    if (options.autoDiscoverOnStart !== false) {
      await manager.discoverDefaultAccounts();
    }

    return manager;
  }

  private async sweepOrphanIsolatedDirs(): Promise<void> {
    for (const provider of PROVIDER_IDS) {
      const providerDir = join(this.accountsRootDir, provider);
      let entries: string[];
      try {
        const providerStat = await lstat(providerDir);
        if (providerStat.isSymbolicLink() || !providerStat.isDirectory()) continue;
        entries = await readdir(providerDir);
      } catch {
        continue;
      }
      const knownIds = new Set(this.state.providers[provider].accounts.map((a) => a.id));
      for (const entry of entries) {
        if (!ACCOUNT_ID_PATTERN.test(entry) || knownIds.has(entry)) continue;
        await this.safeRemoveIsolatedDir(provider, entry, true).catch(() => {});
      }
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new AccountConflictError("AccountManager is disposed");
    }
  }

  private withAccountLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prev = this.accountOpLocks.get(key) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    const tracked = tail.finally(() => {
      if (this.accountOpLocks.get(key) === tracked) {
        this.accountOpLocks.delete(key);
      }
    });
    this.accountOpLocks.set(key, tracked);
    return run;
  }

  /**
   * Transactional state update: runs `mutator` on deep-cloned draft copies and ONLY commits
   * in-memory state after `writeTextAtomicDurable` succeeds on disk.
   */
  private enqueueTransaction<T>(
    mutator: (draft: {
      state: AccountsState;
      unlinkedDefaults: Set<ProviderId>;
      pendingOnboarding: Set<string>;
    }) =>
      | Promise<{ changed: boolean; broadcast?: boolean; value: T }>
      | { changed: boolean; broadcast?: boolean; value: T },
  ): Promise<T> {
    const next = this.writeQueue.then(
      async () => {
        const draft = {
          state: structuredClone(this.state),
          unlinkedDefaults: new Set(this.unlinkedDefaultProviders),
          pendingOnboarding: new Set(this.pendingOnboardingAccountIds),
        };
        const result = await mutator(draft);
        if (!result.changed) {
          return result.value;
        }
        // Keep every workspace order aligned with the shared account pool:
        // drop removed accounts and append newly added accounts at the end.
        for (const provider of PROVIDER_IDS) {
          const pool = draft.state.providers[provider];
          const currentIds = pool.accounts.map((acc) => acc.id);
          const currentSet = new Set(currentIds);
          for (const [workspaceKey, order] of Object.entries(pool.workspaceOrders)) {
            const kept: string[] = [];
            const seen = new Set<string>();
            for (const id of order) {
              if (!currentSet.has(id) || seen.has(id)) continue;
              seen.add(id);
              kept.push(id);
            }
            for (const id of currentIds) {
              if (!seen.has(id)) kept.push(id);
            }
            pool.workspaceOrders[workspaceKey] = kept;
          }
        }
        const unlinkedList = [...draft.unlinkedDefaults];
        const nextState = AccountsStateSchema.parse({
          ...draft.state,
          unlinkedDefaultProviders: unlinkedList,
          version: this.state.version + 1,
          updatedAt: new Date().toISOString(),
        });
        const doc: PersistedAccountsDocument = {
          version: nextState.version,
          providers: nextState.providers,
          unlinkedDefaultProviders: unlinkedList,
          pendingOnboardingAccountIds: [...draft.pendingOnboarding],
          updatedAt: nextState.updatedAt,
        };
        await writeTextAtomicDurable(
          this.accountsFilePath,
          `${JSON.stringify(doc, null, 2)}\n`,
          0o600,
        );
        this.state = nextState;
        this.unlinkedDefaultProviders = draft.unlinkedDefaults;
        this.pendingOnboardingAccountIds = draft.pendingOnboarding;
        if (result.broadcast !== false) {
          this.onAccountsChanged?.(this.cloneState());
        }
        for (const listener of [...this.stateListeners]) listener();
        return result.value;
      },
      async () => {
        throw new Error("Unexpected rejected writeQueue tail");
      },
    );
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Calls `listener` after every committed account change. Returns the unsubscribe function. */
  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private cloneState(): AccountsState {
    return AccountsStateSchema.parse(structuredClone(this.state));
  }

  private emitAuthSession(record: ActiveOnboardingRecord): void {
    const snapshot = AccountOnboardingSessionSchema.parse(structuredClone(record.session));
    this.onAuthSessionChanged?.(snapshot);
  }

  private pruneFinishedSessions(): void {
    const now = Date.now();
    const finished: Array<[string, number]> = [];
    for (const [id, rec] of this.onboardingSessions.entries()) {
      if (!rec.finished) continue;
      if (rec.finishedAtMs !== null && now - rec.finishedAtMs > FINISHED_SESSION_TTL_MS) {
        this.onboardingSessions.delete(id);
      } else {
        finished.push([id, rec.finishedAtMs ?? now]);
      }
    }
    if (finished.length > MAX_RETAINED_FINISHED_SESSIONS) {
      finished.sort((a, b) => a[1] - b[1]);
      const toDrop = finished.length - MAX_RETAINED_FINISHED_SESSIONS;
      for (let i = 0; i < toDrop; i += 1) {
        this.onboardingSessions.delete(finished[i]![0]);
      }
    }
  }

  private countActiveOnboardingSessions(): number {
    let count = 0;
    for (const rec of this.onboardingSessions.values()) {
      if (!rec.finished) count += 1;
    }
    return count;
  }

  private reserveOnboardingSlot(): void {
    this.pruneFinishedSessions();
    if (
      this.countActiveOnboardingSessions() + this.reservedOnboardingSlots >=
      MAX_CONCURRENT_ONBOARDING_SESSIONS
    ) {
      throw new AccountConflictError(
        `Maximum concurrent onboarding sessions (${MAX_CONCURRENT_ONBOARDING_SESSIONS}) reached`,
      );
    }
    this.reservedOnboardingSlots += 1;
  }

  getState(): AccountsState {
    return this.cloneState();
  }

  listAccounts(provider?: ProviderId): ProviderAccount[] {
    if (provider) {
      return structuredClone(this.state.providers[provider].accounts);
    }
    return PROVIDER_IDS.flatMap((p) => structuredClone(this.state.providers[p].accounts));
  }

  getAccount(provider: ProviderId, accountId: string): ProviderAccount | undefined {
    const found = this.state.providers[provider].accounts.find((a) => a.id === accountId);
    return found ? structuredClone(found) : undefined;
  }

  getIsolatedAccountDir(provider: ProviderId, accountId: string): string {
    return getIsolatedAccountPath(this.accountsRootDir, provider, accountId);
  }

  /** Claude keeps the user's own MCP servers in this file, outside its config folder. */
  getUserClaudeConfigPath(): string {
    return join(this.roots.homeDir, ".claude.json");
  }

  getProviderDefaultDir(provider: ProviderId): string {
    return getDefaultDirForProvider(this.roots, provider);
  }

  getAccountConfigDir(provider: ProviderId, accountId: string): string | null {
    const account = this.state.providers[provider].accounts.find((a) => a.id === accountId);
    if (!account) return null;
    if (account.kind === "isolated") {
      return this.getIsolatedAccountDir(provider, accountId);
    }
    return getDefaultDirForProvider(this.roots, provider);
  }

  private trackProbe<T>(promise: Promise<T>): Promise<T> {
    this.activeProbes.add(promise);
    return promise.finally(() => {
      this.activeProbes.delete(promise);
    });
  }

  async discoverDefaultAccounts(
    providers: readonly ProviderId[] = PROVIDER_IDS,
    options: { forceRelink?: boolean } = {},
  ): Promise<AccountsState> {
    this.assertNotDisposed();
    const targets = providers.filter((provider) => {
      const pool = this.state.providers[provider];
      const hasDefault = pool.accounts.some((acc) => acc.kind === "default_cli");
      if (hasDefault) return false;
      if (!options.forceRelink && this.unlinkedDefaultProviders.has(provider)) {
        return false;
      }
      return true;
    });

    if (targets.length === 0) {
      return this.getState();
    }

    const config = this.getConfig();
    const probes = await Promise.all(
      targets.map(async (provider) => {
        const result = await this.trackProbe(
          probeProviderAccountAuth({
            provider,
            kind: "default_cli",
            config,
            roots: this.roots,
            baseEnv: this.baseEnv,
            signal: this.disposeController.signal,
          }),
        );
        return { provider, result };
      }),
    );

    if (this.disposed) {
      return this.getState();
    }

    return this.enqueueTransaction((draft) => {
      let changed = false;
      const nowIso = new Date().toISOString();

      for (const { provider, result } of probes) {
        if (!result.authenticated) continue;
        const pool = draft.state.providers[provider];
        if (pool.accounts.some((acc) => acc.kind === "default_cli")) continue;
        if (!options.forceRelink && draft.unlinkedDefaults.has(provider)) continue;

        draft.unlinkedDefaults.delete(provider);
        const defaultAcc = ProviderAccountSchema.parse({
          id: defaultAccountId(provider),
          provider,
          label: DEFAULT_LABELS[provider],
          kind: "default_cli",
          enabled: true,
          status: result.reauthRequired ? "reauth_required" : "ready",
          cooldownUntil: null,
          lastError: result.reauthRequired ? (result.error ?? DEFAULT_AGY_VERIFICATION_ERROR) : null,
          accountHint: result.accountHint,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        pool.accounts = [defaultAcc, ...pool.accounts];
        changed = true;
      }

      return {
        changed,
        broadcast: true,
        value: AccountsStateSchema.parse({
          ...draft.state,
          unlinkedDefaultProviders: [...draft.unlinkedDefaults],
          version: changed ? this.state.version + 1 : this.state.version,
          updatedAt: changed ? nowIso : this.state.updatedAt,
        }),
      };
    });
  }

  reorderAccounts(provider: ProviderId, accountIdsInput: string[]): Promise<AccountsState> {
    this.assertNotDisposed();
    const parsed = ReorderProviderAccountsRequestSchema.parse({ accountIds: accountIdsInput });
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      const existingById = new Map(pool.accounts.map((acc) => [acc.id, acc]));
      if (parsed.accountIds.length !== pool.accounts.length) {
        throw new AccountValidationError(
          `Reorder list for '${provider}' must contain exactly ${pool.accounts.length} account IDs`,
        );
      }

      const reordered: ProviderAccount[] = [];
      for (const id of parsed.accountIds) {
        const account = existingById.get(id);
        if (!account) {
          throw new AccountValidationError(
            `Unknown account ID '${id}' in reorder list for '${provider}'`,
          );
        }
        reordered.push(account);
      }

      pool.accounts = reordered;
      return { changed: true, broadcast: true, value: draft.state };
    }).then(() => this.getState());
  }

  setWorkspaceAccountOrder(
    provider: ProviderId,
    workspaceKeyInput: string,
    accountIdsInput: string[],
  ): Promise<AccountsState> {
    this.assertNotDisposed();
    const parsed = SetWorkspaceAccountOrderRequestSchema.safeParse({
      workspaceKey: workspaceKeyInput,
      accountIds: accountIdsInput,
    });
    if (!parsed.success) {
      throw new AccountValidationError(
        parsed.error.issues[0]?.message ?? "Invalid workspace account order",
      );
    }
    const { workspaceKey, accountIds } = parsed.data;
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      const existingIds = new Set(pool.accounts.map((acc) => acc.id));
      if (accountIds.length !== pool.accounts.length) {
        throw new AccountValidationError(
          `Workspace order list for '${provider}' must contain exactly ${pool.accounts.length} account IDs`,
        );
      }
      for (const id of accountIds) {
        if (!existingIds.has(id)) {
          throw new AccountValidationError(
            `Unknown account ID '${id}' in workspace order list for '${provider}'`,
          );
        }
      }
      pool.workspaceOrders[workspaceKey] = [...accountIds];
      return { changed: true, broadcast: true, value: draft.state };
    }).then(() => this.getState());
  }

  clearWorkspaceAccountOrder(
    provider: ProviderId,
    workspaceKeyInput: string,
  ): Promise<AccountsState> {
    this.assertNotDisposed();
    const parsedKey = WorkspaceAccountOrderKeySchema.safeParse(workspaceKeyInput);
    if (!parsedKey.success) {
      throw new AccountValidationError(
        parsedKey.error.issues[0]?.message ?? "Invalid workspace key",
      );
    }
    const workspaceKey = parsedKey.data;
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      if (!Object.prototype.hasOwnProperty.call(pool.workspaceOrders, workspaceKey)) {
        return { changed: false, broadcast: false, value: draft.state };
      }
      delete pool.workspaceOrders[workspaceKey];
      return { changed: true, broadcast: true, value: draft.state };
    }).then(() => this.getState());
  }

  updateAccount(
    provider: ProviderId,
    accountId: string,
    patchInput: UpdateProviderAccountPatch,
  ): Promise<ProviderAccount> {
    this.assertNotDisposed();
    assertValidAccountId(accountId);
    const patch = UpdateProviderAccountPatchSchema.parse(patchInput);
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      const idx = pool.accounts.findIndex((a) => a.id === accountId);
      if (idx === -1) {
        throw new AccountNotFoundError(provider, accountId);
      }
      const existing = pool.accounts[idx]!;
      const updated = ProviderAccountSchema.parse({
        ...existing,
        label: patch.label ?? existing.label,
        enabled: patch.enabled ?? existing.enabled,
        updatedAt: new Date().toISOString(),
      });
      pool.accounts[idx] = updated;
      return { changed: true, broadcast: true, value: structuredClone(updated) };
    });
  }

  updatePolicy(
    provider: ProviderId,
    patchInput: UpdateProviderAccountPolicyPatch,
  ): Promise<ProviderAccountPolicy> {
    this.assertNotDisposed();
    const patch = UpdateProviderAccountPolicyPatchSchema.parse(patchInput);
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      const nextPolicy = ProviderAccountPolicySchema.parse({
        ...pool.policy,
        ...(patch.autoFallbackEnabled !== undefined
          ? { autoFallbackEnabled: patch.autoFallbackEnabled }
          : {}),
        ...(patch.waitOnAllExhaustedEnabled !== undefined
          ? { waitOnAllExhaustedEnabled: patch.waitOnAllExhaustedEnabled }
          : {}),
        ...(patch.prioritizeEarliestWeeklyReset !== undefined
          ? { prioritizeEarliestWeeklyReset: patch.prioritizeEarliestWeeklyReset }
          : {}),
      });
      pool.policy = nextPolicy;
      return { changed: true, broadcast: true, value: structuredClone(nextPolicy) };
    });
  }

  resetCooldown(
    provider: ProviderId,
    accountId: string,
    observed?: ProviderAccount,
  ): Promise<ProviderAccount> {
    this.assertNotDisposed();
    assertValidAccountId(accountId);
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      const idx = pool.accounts.findIndex((a) => a.id === accountId);
      if (idx === -1) {
        throw new AccountNotFoundError(provider, accountId);
      }
      const existing = pool.accounts[idx]!;
      // Recheck inside the transaction: a turn may have set a new limit during the poll.
      if (
        observed &&
        (!existing.enabled ||
          existing.status !== "cooldown" ||
          existing.updatedAt !== observed.updatedAt ||
          existing.createdAt !== observed.createdAt ||
          existing.cooldownUntil !== observed.cooldownUntil ||
          this.inFlightAccountAuth.has(accountKey(provider, accountId)))
      ) {
        return { changed: false, value: structuredClone(existing) };
      }
      if (existing.status === "reauth_required" || existing.status === "authenticating") {
        throw new AccountConflictError(
          `Cannot reset cooldown for account '${accountId}' while status is '${existing.status}'`,
        );
      }
      const updated = ProviderAccountSchema.parse({
        ...existing,
        status: "ready",
        cooldownUntil: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      });
      pool.accounts[idx] = updated;
      return { changed: true, broadcast: true, value: structuredClone(updated) };
    });
  }

  setAccountRuntimeStatus(
    provider: ProviderId,
    accountId: string,
    update: {
      status: AccountStatus;
      cooldownUntil?: string | null;
      lastError?: string | null;
      accountHint?: string | null;
    },
  ): Promise<ProviderAccount> {
    this.assertNotDisposed();
    assertValidAccountId(accountId);
    const key = accountKey(provider, accountId);
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      const idx = pool.accounts.findIndex((a) => a.id === accountId);
      if (idx === -1) {
        throw new AccountNotFoundError(provider, accountId);
      }
      const existing = pool.accounts[idx]!;
      if (this.inFlightAccountAuth.has(key) && update.status !== "authenticating") {
        return { changed: false, value: structuredClone(existing) };
      }
      const nextCooldownUntil =
        update.cooldownUntil !== undefined
          ? update.cooldownUntil
          : update.status === "ready"
            ? null
            : existing.cooldownUntil;
      const updated = ProviderAccountSchema.parse({
        ...existing,
        status: update.status,
        cooldownUntil: nextCooldownUntil,
        lastError: update.lastError !== undefined ? update.lastError : existing.lastError,
        accountHint:
          update.accountHint !== undefined ? update.accountHint : existing.accountHint,
        updatedAt: new Date().toISOString(),
      });
      pool.accounts[idx] = updated;
      return { changed: true, broadcast: true, value: structuredClone(updated) };
    });
  }

  /**
   * Atomically expires all cooldown accounts for `provider` whose `cooldownUntil <= nowMs`
   * against live serialized state so concurrent sessions can never overwrite fresh cooldown
   * or `reauth_required` transitions back to `ready`.
   */
  expireElapsedCooldowns(provider: ProviderId, nowMs: number = Date.now()): Promise<string[]> {
    this.assertNotDisposed();
    return this.enqueueTransaction((draft) => {
      const pool = draft.state.providers[provider];
      const expiredIds: string[] = [];
      const nowIso = new Date().toISOString();
      for (let i = 0; i < pool.accounts.length; i += 1) {
        const acc = pool.accounts[i]!;
        if (acc.status !== "cooldown") continue;
        const key = accountKey(provider, acc.id);
        if (this.inFlightAccountAuth.has(key)) continue;
        const parsed = acc.cooldownUntil ? Date.parse(acc.cooldownUntil) : Number.NaN;
        if (!Number.isNaN(parsed) && parsed > nowMs) continue;
        pool.accounts[i] = ProviderAccountSchema.parse({
          ...acc,
          status: "ready",
          cooldownUntil: null,
          lastError: null,
          updatedAt: nowIso,
        });
        expiredIds.push(acc.id);
      }
      return {
        changed: expiredIds.length > 0,
        broadcast: expiredIds.length > 0,
        value: expiredIds,
      };
    });
  }

  async prepareLaunchOverride(
    provider: ProviderId,
    accountId: string,
  ): Promise<ProviderAccountLaunchOverride> {
    this.assertNotDisposed();
    assertValidAccountId(accountId);
    const key = accountKey(provider, accountId);
    if (this.removingAccounts.has(key)) {
      throw new AccountConflictError("This account is currently being removed");
    }
    return this.withAccountLock(key, async () => {
      this.assertNotDisposed();
      if (this.removingAccounts.has(key)) {
        throw new AccountConflictError("This account is currently being removed");
      }
      const account = this.state.providers[provider].accounts.find((a) => a.id === accountId);
      if (!account) {
        throw new AccountNotFoundError(provider, accountId);
      }

      if (account.kind === "isolated") {
        let isolatedDir: string;
        try {
          isolatedDir = await ensureIsolatedAccountDir(
            this.accountsRootDir,
            provider,
            account.id,
          );
          await syncIsolatedAccountConfig({
            provider,
            isolatedDir,
            roots: this.roots,
          });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code ?? "";
          if (!/^E[A-Z]+$/.test(code)) throw err;
          // The chat shows this text on paired devices too, so leave out the folder path.
          throw new Error(`Could not prepare the account folder (${code})`, { cause: err });
        }
        return buildAccountLaunchOverride({
          accountId: account.id,
          provider,
          kind: "isolated",
          isolatedDir,
          customUserHome: provider === "antigravity"
            ? customDefaultDirForProvider(this.roots, provider)
            : undefined,
        });
      }

      return buildAccountLaunchOverride({
        accountId: account.id,
        provider,
        kind: "default_cli",
        customDefaultDir: customDefaultDirForProvider(this.roots, provider),
      });
    });
  }

  getOnboardingSession(sessionId: string): AccountOnboardingSession | undefined {
    this.pruneFinishedSessions();
    const record = this.onboardingSessions.get(sessionId);
    return record ? AccountOnboardingSessionSchema.parse(structuredClone(record.session)) : undefined;
  }

  listOnboardingSessions(): AccountOnboardingSession[] {
    this.pruneFinishedSessions();
    return [...this.onboardingSessions.values()].map((record) =>
      AccountOnboardingSessionSchema.parse(structuredClone(record.session)),
    );
  }

  async startOnboarding(
    requestInput: StartAccountOnboardingRequest,
  ): Promise<AccountOnboardingSession> {
    this.assertNotDisposed();
    const request = StartAccountOnboardingRequestSchema.parse(requestInput);
    const { provider } = request;
    const mode: OAuthLoginMode = request.mode ?? SUPPORTED_OAUTH_LOGIN_MODES[provider][0]!;
    const timeoutMs = request.timeoutMs ?? DEFAULT_ONBOARDING_TIMEOUT_MS;

    // Reserve concurrency slot synchronously before any await.
    this.reserveOnboardingSlot();
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotReleased) {
        slotReleased = true;
        this.reservedOnboardingSlots = Math.max(0, this.reservedOnboardingSlots - 1);
      }
    };

    const accountId = `${provider}-${randomUUID().slice(0, 8)}`;
    const key = accountKey(provider, accountId);

    try {
      return await this.withAccountLock(key, async () => {
        this.assertNotDisposed();
        const existingCount = this.state.providers[provider].accounts.length;
        const label =
          request.label ?? `${PROVIDER_DISPLAY_PREFIX[provider]} Account #${existingCount + 1}`;

        const isolatedDir = await ensureIsolatedAccountDir(
          this.accountsRootDir,
          provider,
          accountId,
        );
        try {
          await syncIsolatedAccountConfig({
            provider,
            isolatedDir,
            roots: this.roots,
          });
        } catch (err) {
          await rm(isolatedDir, { recursive: true, force: true }).catch(() => {});
          throw err;
        }

        this.inFlightAccountAuth.add(key);

        const nowIso = new Date().toISOString();
        const newAccount = ProviderAccountSchema.parse({
          id: accountId,
          provider,
          label,
          kind: "isolated",
          enabled: true,
          status: "authenticating",
          cooldownUntil: null,
          lastError: null,
          accountHint: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        try {
          await this.enqueueTransaction((draft) => {
            draft.state.providers[provider].accounts.push(newAccount);
            draft.pendingOnboarding.add(accountId);
            return { changed: true, broadcast: true, value: undefined };
          });
        } catch (err) {
          this.inFlightAccountAuth.delete(key);
          await rm(isolatedDir, { recursive: true, force: true }).catch(() => {});
          throw err;
        }

        try {
          return await this.launchOnboardingProcess({
            account: newAccount,
            mode,
            timeoutMs,
            isReauth: false,
            previousStatus: "authenticating",
            isolatedDir,
            onRegistered: releaseSlot,
          });
        } catch (err) {
          this.inFlightAccountAuth.delete(key);
          await rm(isolatedDir, { recursive: true, force: true }).catch(() => {});
          await this.enqueueTransaction((draft) => {
            draft.pendingOnboarding.delete(accountId);
            const pool = draft.state.providers[provider];
            const nextAccounts = pool.accounts.filter((a) => a.id !== accountId);
            const changed = nextAccounts.length !== pool.accounts.length;
            pool.accounts = nextAccounts;
            return { changed, broadcast: true, value: undefined };
          }).catch(() => {});
          throw err;
        }
      });
    } finally {
      releaseSlot();
    }
  }

  async startReauth(
    provider: ProviderId,
    accountId: string,
    options: { mode?: OAuthLoginMode; timeoutMs?: number } = {},
  ): Promise<AccountOnboardingSession> {
    this.assertNotDisposed();
    assertValidAccountId(accountId);
    const mode: OAuthLoginMode = options.mode ?? SUPPORTED_OAUTH_LOGIN_MODES[provider][0]!;
    if (!isSupportedOAuthLoginMode(provider, mode)) {
      throw new AccountValidationError(
        `OAuth login mode '${mode}' is not supported for provider '${provider}'`,
      );
    }

    const key = accountKey(provider, accountId);
    if (this.removingAccounts.has(key)) {
      throw new AccountConflictError("This account is currently being removed");
    }
    if (this.inFlightAccountAuth.has(key)) {
      throw new AccountConflictError(
        `An authentication session is already in progress for account '${accountId}'`,
      );
    }

    this.reserveOnboardingSlot();
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotReleased) {
        slotReleased = true;
        this.reservedOnboardingSlots = Math.max(0, this.reservedOnboardingSlots - 1);
      }
    };

    // Acquire synchronously before any await to prevent concurrent startReauth races.
    this.inFlightAccountAuth.add(key);

    try {
      return await this.withAccountLock(key, async () => {
        let previousStatus: AccountStatus = "reauth_required";
        let statusMutated = false;

        try {
          this.assertNotDisposed();
          if (this.removingAccounts.has(key)) {
            throw new AccountConflictError("This account is currently being removed");
          }
          const existing = this.state.providers[provider].accounts.find((a) => a.id === accountId);
          if (!existing) {
            throw new AccountNotFoundError(provider, accountId);
          }

          const timeoutMs = options.timeoutMs ?? DEFAULT_ONBOARDING_TIMEOUT_MS;
          previousStatus = existing.status === "authenticating" ? "reauth_required" : existing.status;

          let isolatedDir: string | undefined;
          if (existing.kind === "isolated") {
            isolatedDir = await ensureIsolatedAccountDir(this.accountsRootDir, provider, accountId);
            await syncIsolatedAccountConfig({
              provider,
              isolatedDir,
              roots: this.roots,
            });
          }

          const updatedAccount = await this.enqueueTransaction((draft) => {
            const pool = draft.state.providers[provider];
            const idx = pool.accounts.findIndex((a) => a.id === accountId);
            if (idx === -1) {
              throw new AccountNotFoundError(provider, accountId);
            }
            const cur = pool.accounts[idx]!;
            const next = ProviderAccountSchema.parse({
              ...cur,
              status: "authenticating",
              lastError: null,
              updatedAt: new Date().toISOString(),
            });
            pool.accounts[idx] = next;
            return { changed: true, broadcast: true, value: structuredClone(next) };
          });
          statusMutated = true;

          return await this.launchOnboardingProcess({
            account: updatedAccount,
            mode,
            timeoutMs,
            isReauth: true,
            previousStatus,
            isolatedDir,
            onRegistered: releaseSlot,
          });
        } catch (err) {
          this.inFlightAccountAuth.delete(key);
          if (statusMutated) {
            await this.enqueueTransaction((draft) => {
              const pool = draft.state.providers[provider];
              const idx = pool.accounts.findIndex((a) => a.id === accountId);
              if (idx === -1) return { changed: false, value: undefined };
              pool.accounts[idx] = ProviderAccountSchema.parse({
                ...pool.accounts[idx]!,
                status: previousStatus,
                updatedAt: new Date().toISOString(),
              });
              return { changed: true, broadcast: true, value: undefined };
            }).catch(() => {});
          }
          throw err;
        }
      });
    } finally {
      releaseSlot();
    }
  }

  private async launchOnboardingProcess(params: {
    account: ProviderAccount;
    mode: OAuthLoginMode;
    timeoutMs: number;
    isReauth: boolean;
    previousStatus: AccountStatus;
    isolatedDir?: string;
    onRegistered?: () => void;
  }): Promise<AccountOnboardingSession> {
    const { account, mode, timeoutMs, isReauth, previousStatus, isolatedDir, onRegistered } =
      params;
    const provider = account.provider;
    const config = this.getConfig();

    const accountOverride = buildAccountLaunchOverride({
      accountId: account.id,
      provider,
      kind: account.kind,
      isolatedDir,
      customDefaultDir:
        account.kind === "default_cli"
          ? customDefaultDirForProvider(this.roots, provider)
          : undefined,
    });

    const overlays: Array<Record<string, string | undefined>> = [];
    if (mode === "manual_code") {
      overlays.push({ NO_BROWSER: "true", BROWSER: "none" });
    }

    const env = createProviderEnv(provider, config, {
      baseEnv: this.baseEnv,
      account: accountOverride,
      overlays,
    });
    const resolvedCommand = resolveProviderCommand(provider, config);
    const cleanPrefixArgs = stripRuntimeSubcommandArgs(resolvedCommand.prefixArgs);
    const loginArgs = this.buildLoginArgs(provider, cleanPrefixArgs, mode, accountOverride);
    // agy reads the code from this exact process. A separate shell would start a different login.
    const signInCommand = provider === "antigravity" ? undefined : this.buildSignInCommandLine(
      provider,
      resolvedCommand.binary,
      loginArgs,
      accountOverride.env,
      accountOverride.unsetEnv,
      mode,
    );

    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + timeoutMs);
    const sessionId = `auth-${randomUUID().slice(0, 12)}`;

    const geminiCredsDir =
      provider === "gemini"
        ? account.kind === "isolated" && isolatedDir
          ? join(isolatedDir, ".gemini")
          : this.roots.geminiDir
        : null;

    const record: ActiveOnboardingRecord = {
      session: AccountOnboardingSessionSchema.parse({
        sessionId,
        accountId: account.id,
        provider,
        label: account.label,
        mode,
        isReauth,
        status: "pending",
        authUrl: null,
        deviceCode: null,
        awaitingCodeInput: mode === "manual_code",
        promptMessage: null,
        signInCommand: signInCommand ?? null,
        error: null,
        startedAt: startedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        updatedAt: startedAt.toISOString(),
      }),
      handle: null,
      spawnAbortController: new AbortController(),
      timeoutTimer: null,
      geminiPollTimer: null,
      outputBuffer: "",
      ansiCarry: "",
      submittedSecrets: [],
      inputSubmitted: false,
      previousStatus,
      isolatedDir,
      finished: false,
      finishedAtMs: null,
      cancelRequested: false,
      cancelReason: null,
      skipAccountCleanup: false,
      logoutSignal: null,
      timedOut: false,
      geminiVerifiedEarly: false,
      geminiInitialFingerprint: null,
      geminiFirstDetectedAtMs: null,
      finalizePromise: null,
    };

    // Register BEFORE any async work so cancel, removeAccount, and dispose always see this session.
    this.onboardingSessions.set(sessionId, record);
    onRegistered?.();
    this.emitAuthSession(record);

    if (geminiCredsDir) {
      record.geminiInitialFingerprint = await snapshotGeminiCredentialsFingerprint(geminiCredsDir, {
        includeMacOsKeychain: account.kind === "default_cli",
        signal: record.spawnAbortController.signal,
      });
    }

    const binaryPath = await resolveExecutablePath(resolvedCommand.binary, env);

    if (record.cancelRequested || record.timedOut || record.finished || this.disposed) {
      await this.finalizeOnboardingFailure(
        record,
        record.timedOut ? "timed_out" : "cancelled",
        record.timedOut
          ? `Authentication timed out after ${timeoutMs}ms`
          : "Authentication cancelled",
      );
      return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
    }

    if (!binaryPath) {
      await this.finalizeOnboardingFailure(
        record,
        "failed",
        `Executable '${resolvedCommand.binary}' not found`,
      );
      return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
    }

    const secretValues = collectProviderSecretValues(provider, config, this.baseEnv);

    try {
      const handle = await spawnInteractiveProcess({
        command: binaryPath,
        args: loginArgs,
        cwd: isolatedDir ?? this.homeDir,
        env,
        usePty: provider !== "antigravity",
        signal: record.spawnAbortController.signal,
        onOutput: (chunk) => {
          if (record.finished) return;
          const { cleanText, nextCarry } = splitAnsiSafeChunk(record.ansiCarry, chunk);
          record.ansiCarry = nextCarry;
          const combined = record.outputBuffer + cleanText;
          record.outputBuffer =
            combined.length > MAX_ONBOARDING_OUTPUT_BYTES
              ? combined.slice(-MAX_ONBOARDING_OUTPUT_BYTES)
              : combined;

          const signals = parseOnboardingOutputSignals(record.outputBuffer, provider, mode);
          let updated = false;
          // Stop updating authUrl once user submits code to prevent echoing callback URLs with ?code=.
          if (
            !record.inputSubmitted &&
            signals.authUrl &&
            record.session.authUrl !== signals.authUrl
          ) {
            record.session.authUrl = signals.authUrl;
            updated = true;
          }
          if (
            !record.inputSubmitted &&
            signals.deviceCode &&
            record.session.deviceCode !== signals.deviceCode
          ) {
            record.session.deviceCode = signals.deviceCode;
            updated = true;
          }
          if (signals.awaitingCodeInput && !record.session.awaitingCodeInput) {
            record.session.awaitingCodeInput = true;
            updated = true;
          }
          if (
            !record.inputSubmitted &&
            !record.session.promptMessage &&
            signals.promptMessage
          ) {
            record.session.promptMessage = signals.promptMessage;
            updated = true;
          }
          if (
            record.session.status === "pending" &&
            (record.session.authUrl || record.session.deviceCode || record.session.awaitingCodeInput)
          ) {
            record.session.status = "awaiting_user";
            updated = true;
          }
          if (updated) {
            record.session.updatedAt = new Date().toISOString();
            this.emitAuthSession(record);
          }
        },
      });
      if (record.cancelRequested || record.timedOut || record.finished || this.disposed) {
        await handle.kill();
        await this.finalizeOnboardingFailure(
          record,
          record.timedOut ? "timed_out" : "cancelled",
          record.timedOut
            ? `Authentication timed out after ${timeoutMs}ms`
            : "Authentication cancelled",
        );
        return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
      }
      record.handle = handle;
    } catch (err) {
      if (record.cancelRequested || record.timedOut || this.disposed) {
        await this.finalizeOnboardingFailure(
          record,
          record.timedOut ? "timed_out" : "cancelled",
          record.timedOut
            ? `Authentication timed out after ${timeoutMs}ms`
            : "Authentication cancelled",
        );
      } else {
        const message = redactOnboardingText(
          err instanceof Error ? err.message : String(err),
          [...secretValues, ...record.submittedSecrets],
        );
        await this.finalizeOnboardingFailure(record, "failed", message);
      }
      return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
    }

    // Gemini CLI enters an interactive REPL after OAuth instead of exiting.
    // Poll credentials, strictly requiring TOKEN fingerprint change on reauth, allowing
    // google_accounts.json to settle, killing REPL, and re-checking cancel/dispose before finalizing.
    if (provider === "gemini" && geminiCredsDir) {
      const pollIntervalMs =
        account.kind === "default_cli" && process.platform === "darwin" ? 500 : 100;
      let pollInFlight = false;
      record.geminiPollTimer = setInterval(() => {
        if (pollInFlight || record.finished || record.cancelRequested || record.timedOut) {
          return;
        }
        pollInFlight = true;
        void (async () => {
          const probe = await verifyGeminiCredentialFiles(geminiCredsDir, {
            allowMacOsKeychainDefault: account.kind === "default_cli",
            signal: record.spawnAbortController.signal,
          });
          if (
            !probe.authenticated ||
            record.finished ||
            record.cancelRequested ||
            record.timedOut ||
            this.disposed
          ) {
            return;
          }
          const currentFp = await snapshotGeminiCredentialsFingerprint(geminiCredsDir, {
            includeMacOsKeychain: account.kind === "default_cli",
            signal: record.spawnAbortController.signal,
          });
          if (isReauth && record.geminiInitialFingerprint) {
            if (currentFp.tokensHash === record.geminiInitialFingerprint.tokensHash) {
              return;
            }
          }
          const nowMs = Date.now();
          if (record.geminiFirstDetectedAtMs === null) {
            record.geminiFirstDetectedAtMs = nowMs;
          }
          const accountsChanged =
            !record.geminiInitialFingerprint ||
            currentFp.accountsHash !== record.geminiInitialFingerprint.accountsHash;
          const settled = isReauth
            ? accountsChanged || nowMs - record.geminiFirstDetectedAtMs >= GEMINI_CRED_SETTLE_MS
            : Boolean(probe.accountHint) ||
              nowMs - record.geminiFirstDetectedAtMs >= GEMINI_CRED_SETTLE_MS;
          if (!settled) {
            return;
          }
          if (record.finished || record.cancelRequested || record.timedOut || this.disposed) {
            return;
          }
          record.geminiVerifiedEarly = true;
          this.clearOnboardingTimers(record);
          try {
            await record.handle?.kill();
          } catch {
            // ignore
          }
          if (record.finished || record.cancelRequested || record.timedOut || this.disposed) {
            if (!record.finished) {
              await this.finalizeOnboardingFailure(
                record,
                record.timedOut ? "timed_out" : "cancelled",
                record.cancelReason ??
                  (record.timedOut
                    ? `Authentication timed out after ${timeoutMs}ms`
                    : "Authentication cancelled"),
              );
            }
            return;
          }
          const finalProbe = await verifyGeminiCredentialFiles(geminiCredsDir, {
            allowMacOsKeychainDefault: account.kind === "default_cli",
            signal: record.spawnAbortController.signal,
          });
          if (record.finished || record.cancelRequested || record.timedOut || this.disposed) {
            if (!record.finished) {
              await this.finalizeOnboardingFailure(
                record,
                record.timedOut ? "timed_out" : "cancelled",
                record.cancelReason ?? "Authentication cancelled",
              );
            }
            return;
          }
          await this.finalizeOnboardingSuccess(
            record,
            finalProbe.accountHint ?? probe.accountHint,
          );
        })()
          .catch(async (err) => {
            if (!record.finished) {
              const message = redactOnboardingText(
                err instanceof Error ? err.message : String(err),
                [...secretValues, ...record.submittedSecrets],
              );
              await this.finalizeOnboardingFailure(record, "failed", message).catch(() => {});
            }
          })
          .finally(() => {
            pollInFlight = false;
          });
      }, pollIntervalMs);
      record.geminiPollTimer.unref();
    }

    record.timeoutTimer = setTimeout(() => {
      if (record.finished) return;
      record.timedOut = true;
      record.spawnAbortController.abort(new Error("Onboarding timed out"));
      void record.handle?.kill();
    }, timeoutMs);
    record.timeoutTimer.unref();

    void record.handle.exited
      .then(async (exit) => {
        this.clearOnboardingTimers(record);
        if (record.finished || record.geminiVerifiedEarly) return;

        if (record.cancelRequested) {
          await this.finalizeOnboardingFailure(
            record,
            "cancelled",
            record.cancelReason ?? "Authentication cancelled by user",
          );
          return;
        }
        if (record.timedOut) {
          await this.finalizeOnboardingFailure(
            record,
            "timed_out",
            `Authentication timed out after ${timeoutMs}ms`,
          );
          return;
        }

        const signals = parseOnboardingOutputSignals(record.outputBuffer, provider, mode);
        if (signals.codexDevice404) {
          await this.finalizeOnboardingFailure(
            record,
            "failed",
            "Codex device-auth returned HTTP 404 (device authentication may be disabled in your ChatGPT settings). Enable device auth in ChatGPT settings or retry with browser login.",
          );
          return;
        }

        if (exit.code !== 0) {
          const rawErr =
            record.outputBuffer.trim().split(/\r?\n/).slice(-3).join(" ").trim() ||
            `Login exited with code ${exit.code ?? "unknown"}`;
          await this.finalizeOnboardingFailure(
            record,
            "failed",
            redactOnboardingText(rawErr, [...secretValues, ...record.submittedSecrets]),
          );
          return;
        }

        record.session.status = "verifying";
        record.session.updatedAt = new Date().toISOString();
        this.emitAuthSession(record);

        const verification = await this.trackProbe(
          probeProviderAccountAuth({
            provider,
            kind: account.kind,
            config: this.getConfig(),
            roots: this.roots,
            isolatedDir,
            baseEnv: this.baseEnv,
            signal: record.spawnAbortController.signal,
          }),
        );

        if (record.finished || record.cancelRequested || record.timedOut || this.disposed) {
          if (!record.finished) {
            await this.finalizeOnboardingFailure(
              record,
              record.timedOut ? "timed_out" : "cancelled",
              record.cancelReason ?? "Authentication cancelled",
            );
          }
          return;
        }

        if (provider === "gemini" && isReauth && geminiCredsDir && verification.authenticated) {
          const currentFp = await snapshotGeminiCredentialsFingerprint(geminiCredsDir, {
            includeMacOsKeychain: account.kind === "default_cli",
            signal: record.spawnAbortController.signal,
          });
          if (record.finished || record.cancelRequested || record.timedOut || this.disposed) {
            if (!record.finished) {
              await this.finalizeOnboardingFailure(
                record,
                record.timedOut ? "timed_out" : "cancelled",
                record.cancelReason ?? "Authentication cancelled",
              );
            }
            return;
          }
          if (
            record.geminiInitialFingerprint &&
            currentFp.tokensHash === record.geminiInitialFingerprint.tokensHash
          ) {
            await this.finalizeOnboardingFailure(
              record,
              "failed",
              "Gemini login exited without updating cached credentials",
            );
            return;
          }
        }

        if (!verification.authenticated) {
          await this.finalizeOnboardingFailure(
            record,
            "failed",
            "Login command exited cleanly, but no valid credentials were verified",
          );
          return;
        }

        await this.finalizeOnboardingSuccess(record, verification.accountHint, {
          reauthRequired: verification.reauthRequired,
          lastError: verification.error ?? null,
        });
      })
      .catch(async (err) => {
        if (!record.finished) {
          const message = redactOnboardingText(
            err instanceof Error ? err.message : String(err),
            [...secretValues, ...record.submittedSecrets],
          );
          await this.finalizeOnboardingFailure(record, "failed", message).catch(() => {});
        } else {
          this.inFlightAccountAuth.delete(accountKey(provider, account.id));
        }
      });

    return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
  }

  private buildLoginArgs(
    provider: ProviderId,
    prefixArgs: string[],
    mode: OAuthLoginMode,
    account: ProviderAccountLaunchOverride,
  ): string[] {
    if (provider === "antigravity") {
      return [...prefixArgs, ...agyAcpArgs(account, true)];
    }
    if (provider === "claude") {
      return [...prefixArgs, "auth", "login"];
    }
    if (provider === "codex") {
      return mode === "device_auth"
        ? [...prefixArgs, "login", "--device-auth"]
        : [...prefixArgs, "login"];
    }
    return [...prefixArgs];
  }

  private buildSignInCommandLine(
    provider: ProviderId,
    binary: string,
    args: string[],
    env: Record<string, string>,
    unsetEnv: readonly string[],
    mode: OAuthLoginMode,
  ): string | undefined {
    const assignments: string[] = [];
    if (provider === "claude" && env["CLAUDE_CONFIG_DIR"]) {
      assignments.push(`CLAUDE_CONFIG_DIR=${env["CLAUDE_CONFIG_DIR"]}`);
    } else if (provider === "codex" && env["CODEX_HOME"]) {
      assignments.push(`CODEX_HOME=${env["CODEX_HOME"]}`);
    } else if (provider === "gemini" && env["GEMINI_CLI_HOME"]) {
      assignments.push(`GEMINI_CLI_HOME=${env["GEMINI_CLI_HOME"]}`);
      if (env["GEMINI_FORCE_FILE_STORAGE"]) {
        assignments.push(`GEMINI_FORCE_FILE_STORAGE=${env["GEMINI_FORCE_FILE_STORAGE"]}`);
      }
    }
    if (mode === "manual_code") {
      assignments.push("NO_BROWSER=true", "BROWSER=none");
    }

    if (process.platform !== "win32") {
      const keyUnsets =
        provider === "claude"
          ? [
              "ANTHROPIC_API_KEY",
              "ANTHROPIC_AUTH_TOKEN",
              "ANTHROPIC_BASE_URL",
              "CLAUDE_CODE_OAUTH_TOKEN",
              "CLAUDE_CONFIG_DIR",
            ]
          : provider === "codex"
            ? [
                "OPENAI_API_KEY",
                "CODEX_API_KEY",
                "CODEX_SQLITE_HOME",
                "OPENAI_BASE_URL",
                "CODEX_HOME",
              ]
            : [
                "GEMINI_API_KEY",
                "GOOGLE_API_KEY",
                "GOOGLE_APPLICATION_CREDENTIALS",
                "GEMINI_FORCE_ENCRYPTED_FILE_STORAGE",
                "GEMINI_CLI_HOME",
              ];
      const unsetArgs = keyUnsets
        .filter((k) => unsetEnv.includes(k) && !(k in env))
        .flatMap((k) => ["-u", k]);
      if (unsetArgs.length > 0) {
        return formatSignInCommand(["env", ...unsetArgs, ...assignments, binary, ...args]);
      }
    }

    return formatSignInCommand([...assignments, binary, ...args]);
  }

  private clearOnboardingTimers(record: ActiveOnboardingRecord): void {
    if (record.timeoutTimer) {
      clearTimeout(record.timeoutTimer);
      record.timeoutTimer = null;
    }
    if (record.geminiPollTimer) {
      clearInterval(record.geminiPollTimer);
      record.geminiPollTimer = null;
    }
  }

  private releaseSessionResources(
    record: ActiveOnboardingRecord,
    clearDisplayArtifacts: boolean,
  ): void {
    record.outputBuffer = "";
    record.ansiCarry = "";
    record.submittedSecrets = [];
    record.handle = null;
    record.finishedAtMs = Date.now();
    record.session.promptMessage = null;
    record.session.awaitingCodeInput = false;
    if (clearDisplayArtifacts) {
      record.session.authUrl = null;
      record.session.deviceCode = null;
    }
  }

  private finalizeOnboardingSuccess(
    record: ActiveOnboardingRecord,
    accountHint: string | null,
    options?: { reauthRequired?: boolean; lastError?: string | null },
  ): Promise<void> {
    if (record.finalizePromise) {
      return record.finalizePromise;
    }
    if (record.cancelRequested || record.timedOut || this.disposed) {
      return this.finalizeOnboardingFailure(
        record,
        record.timedOut ? "timed_out" : "cancelled",
        record.cancelReason ?? "Authentication cancelled",
      );
    }
    record.finished = true;
    this.clearOnboardingTimers(record);
    const { provider, accountId } = record.session;
    const key = accountKey(provider, accountId);

    record.finalizePromise = (async () => {
      let clearArtifacts = false;
      try {
        await this.enqueueTransaction((draft) => {
          draft.pendingOnboarding.delete(accountId);
          const pool = draft.state.providers[provider];
          const idx = pool.accounts.findIndex((a) => a.id === accountId);
          if (idx === -1) {
            return { changed: false, value: undefined };
          }
          const current = pool.accounts[idx]!;
          const needsReauth = options?.reauthRequired === true;
          pool.accounts[idx] = ProviderAccountSchema.parse({
            ...current,
            status: needsReauth ? "reauth_required" : "ready",
            cooldownUntil: null,
            lastError: needsReauth ? (options?.lastError ?? DEFAULT_AGY_VERIFICATION_ERROR) : null,
            accountHint: accountHint ?? current.accountHint,
            updatedAt: new Date().toISOString(),
          });
          return { changed: true, broadcast: true, value: undefined };
        });

        record.session.status = "succeeded";
        record.session.error = null;
        record.session.updatedAt = new Date().toISOString();
      } catch (err) {
        clearArtifacts = true;
        record.session.status = "failed";
        record.session.error = err instanceof Error ? err.message : "Failed to persist account state";
        record.session.updatedAt = new Date().toISOString();
      } finally {
        this.releaseSessionResources(record, clearArtifacts);
        this.emitAuthSession(record);
        this.inFlightAccountAuth.delete(key);
        this.pruneFinishedSessions();
      }
    })();

    return record.finalizePromise;
  }

  private finalizeOnboardingFailure(
    record: ActiveOnboardingRecord,
    finalStatus: "failed" | "cancelled" | "timed_out",
    errorMessage: string,
  ): Promise<void> {
    if (record.finalizePromise) {
      return record.finalizePromise;
    }
    record.finished = true;
    this.clearOnboardingTimers(record);

    const { provider, accountId, isReauth } = record.session;
    const key = accountKey(provider, accountId);
    const effectiveMessage = record.cancelReason ?? errorMessage;
    const skipAccountCleanup = record.skipAccountCleanup;
    const logoutSignal = record.logoutSignal ?? undefined;

    record.finalizePromise = (async () => {
      try {
        if (!skipAccountCleanup) {
          if (isReauth) {
            await this.enqueueTransaction((draft) => {
              const pool = draft.state.providers[provider];
              const idx = pool.accounts.findIndex((a) => a.id === accountId);
              if (idx === -1) return { changed: false, value: undefined };
              const current = pool.accounts[idx]!;
              const restoredStatus: AccountStatus =
                finalStatus === "failed" ? "reauth_required" : record.previousStatus;
              pool.accounts[idx] = ProviderAccountSchema.parse({
                ...current,
                status: restoredStatus,
                lastError: finalStatus === "failed" ? effectiveMessage : current.lastError,
                updatedAt: new Date().toISOString(),
              });
              return { changed: true, broadcast: true, value: undefined };
            }).catch(() => {});
          } else {
            if (record.isolatedDir) {
              await this.safeRemoveIsolatedDir(provider, accountId, true, {
                logoutSignal,
              }).catch(() => {});
            }
            await this.enqueueTransaction((draft) => {
              draft.pendingOnboarding.delete(accountId);
              const pool = draft.state.providers[provider];
              const nextAccounts = pool.accounts.filter((a) => a.id !== accountId);
              const changed = nextAccounts.length !== pool.accounts.length;
              pool.accounts = nextAccounts;
              return { changed, broadcast: true, value: undefined };
            }).catch(() => {});
          }
        }

        record.session.status = finalStatus;
        record.session.error = effectiveMessage;
        record.session.updatedAt = new Date().toISOString();
      } finally {
        this.releaseSessionResources(record, true);
        this.emitAuthSession(record);
        this.inFlightAccountAuth.delete(key);
        this.pruneFinishedSessions();
      }
    })();

    return record.finalizePromise;
  }

  async submitOnboardingInput(
    sessionId: string,
    input: string,
  ): Promise<AccountOnboardingSession> {
    this.assertNotDisposed();
    const parsed = SubmitAccountOnboardingInputRequestSchema.parse({ input });
    const record = this.onboardingSessions.get(sessionId);
    if (!record) {
      throw new OnboardingSessionNotFoundError(sessionId);
    }
    if (record.finished || !record.handle) {
      throw new AccountConflictError(
        `Onboarding session '${sessionId}' is no longer accepting input (${record.session.status})`,
      );
    }

    const trimmed = parsed.input.replace(/[\r\n]+$/, "");
    if (trimmed.length > 0) {
      record.submittedSecrets.push(...extractSecretFragments(trimmed));
    }
    record.inputSubmitted = true;

    const terminator = record.handle.usesPty ? "\r" : "\n";
    const written = record.handle.write(`${trimmed}${terminator}`);
    if (!written) {
      throw new AccountConflictError(
        `Onboarding session '${sessionId}' process stdin is closed`,
      );
    }
    record.session.updatedAt = new Date().toISOString();
    this.emitAuthSession(record);
    return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
  }

  async cancelOnboarding(sessionId: string): Promise<AccountOnboardingSession> {
    const record = this.onboardingSessions.get(sessionId);
    if (!record) {
      throw new OnboardingSessionNotFoundError(sessionId);
    }
    if (record.finalizePromise) {
      await record.finalizePromise.catch(() => {});
      return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
    }
    if (record.finished) {
      return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
    }

    record.cancelRequested = true;
    record.cancelReason ??= "Authentication cancelled by user";
    record.spawnAbortController.abort(new Error("Onboarding cancelled"));
    this.clearOnboardingTimers(record);
    await record.handle?.kill();
    await this.finalizeOnboardingFailure(record, "cancelled", record.cancelReason);
    return AccountOnboardingSessionSchema.parse(structuredClone(record.session));
  }

  private async safeRemoveIsolatedDir(
    provider: ProviderId,
    accountId: string,
    runLogout: boolean,
    options: { logoutSignal?: AbortSignal } = {},
  ): Promise<{ logoutAttempted: boolean; logoutError?: string }> {
    const providerDir = join(this.accountsRootDir, provider);
    try {
      const providerStat = await lstat(providerDir);
      if (providerStat.isSymbolicLink() || !providerStat.isDirectory()) {
        throw new Error(`Provider accounts directory '${providerDir}' must not be a symlink`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { logoutAttempted: false };
      }
      throw err;
    }

    const rawIsolatedDir = getIsolatedAccountPath(this.accountsRootDir, provider, accountId);
    let isolatedDir = rawIsolatedDir;
    let safeToDelete = false;
    try {
      const info = await lstat(rawIsolatedDir);
      if (info.isSymbolicLink()) {
        await rm(rawIsolatedDir, { force: true });
      } else {
        const realProviderDir = await realpath(providerDir);
        const realTarget = await realpath(rawIsolatedDir);
        const rel = path.relative(realProviderDir, realTarget);
        if (rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(`Refusing to remove path outside provider root: ${realTarget}`);
        }
        isolatedDir = realTarget;
        safeToDelete = true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    if (!safeToDelete) {
      return { logoutAttempted: false };
    }

    let logoutAttempted = false;
    let logoutError: string | undefined;
    if (runLogout) {
      const logoutResult = await runIsolatedProviderLogout({
        provider,
        accountId,
        isolatedDir,
        config: this.getConfig(),
        baseEnv: this.baseEnv,
        signal: options.logoutSignal ?? this.disposeController.signal,
      });
      logoutAttempted = logoutResult.attempted;
      logoutError = logoutResult.error;
    }

    await rm(isolatedDir, { recursive: true, force: true });
    return { logoutAttempted, ...(logoutError ? { logoutError } : {}) };
  }

  async removeAccount(
    provider: ProviderId,
    accountId: string,
  ): Promise<RemoveAccountResult> {
    this.assertNotDisposed();
    assertValidAccountId(accountId);
    const key = accountKey(provider, accountId);
    if (this.removingAccounts.has(key)) {
      throw new AccountConflictError(`Account '${accountId}' is already being removed`);
    }
    this.removingAccounts.add(key);

    try {
      return await this.withAccountLock(key, async () => {
        const existing = this.state.providers[provider].accounts.find((a) => a.id === accountId);
        if (!existing) {
          throw new AccountNotFoundError(provider, accountId);
        }

        // Cancel and await any active onboarding session for this provider + account first,
        // keeping isolatedDir removal owned by removeAccount so logoutAttempted/logoutError
        // and accounts_updated are reported accurately exactly once.
        for (const record of this.onboardingSessions.values()) {
          if (
            record.session.provider === provider &&
            record.session.accountId === accountId &&
            (!record.finished || record.finalizePromise)
          ) {
            // Set metadata synchronously BEFORE kill() so even if exited.then runs first in
            // Promise FIFO order, it observes skipAccountCleanup and cancelReason consistently.
            record.cancelRequested = true;
            record.cancelReason = "Account removed";
            record.skipAccountCleanup = true;
            record.spawnAbortController.abort(new Error("Account removed"));
            this.clearOnboardingTimers(record);
            await record.handle?.kill();
            await this.finalizeOnboardingFailure(record, "cancelled", "Account removed").catch(
              () => {},
            );
          }
        }

        if (existing.kind === "default_cli") {
          await this.enqueueTransaction((draft) => {
            const pool = draft.state.providers[provider];
            const nextAccounts = pool.accounts.filter((a) => a.id !== accountId);
            const changed =
              nextAccounts.length !== pool.accounts.length || !draft.unlinkedDefaults.has(provider);
            pool.accounts = nextAccounts;
            draft.unlinkedDefaults.add(provider);
            return { changed, broadcast: true, value: undefined };
          });
          return {
            removed: true,
            kind: "default_cli",
            logoutAttempted: false,
          };
        }

        const { logoutAttempted, logoutError } = await this.safeRemoveIsolatedDir(
          provider,
          accountId,
          true,
        );

        await this.enqueueTransaction((draft) => {
          draft.pendingOnboarding.delete(accountId);
          const pool = draft.state.providers[provider];
          const nextAccounts = pool.accounts.filter((a) => a.id !== accountId);
          const changed = nextAccounts.length !== pool.accounts.length;
          pool.accounts = nextAccounts;
          return { changed, broadcast: true, value: undefined };
        });

        return {
          removed: true,
          kind: "isolated",
          logoutAttempted,
          ...(logoutError ? { logoutError } : {}),
        };
      });
    } finally {
      this.removingAccounts.delete(key);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const allRecords = [...this.onboardingSessions.values()];
    // Use a dedicated short logout timeout signal during shutdown BEFORE aborting disposeController,
    // and attach it synchronously before kill() so exited.then respects the 2.5s cap.
    const shutdownLogoutSignal = AbortSignal.timeout(DISPOSE_LOGOUT_TIMEOUT_MS);
    await Promise.allSettled(
      allRecords.map(async (record) => {
        if (record.finalizePromise) {
          await record.finalizePromise.catch(() => {});
          return;
        }
        if (record.finished) return;
        record.cancelRequested = true;
        record.cancelReason = "Daemon shutting down";
        record.logoutSignal = shutdownLogoutSignal;
        record.spawnAbortController.abort(new Error("Daemon shutting down"));
        this.clearOnboardingTimers(record);
        await record.handle?.kill();
        await this.finalizeOnboardingFailure(record, "cancelled", "Daemon shutting down").catch(
          () => {},
        );
      }),
    );
    this.disposeController.abort(new Error("AccountManager shutting down"));
    await Promise.allSettled([...this.activeProbes]);
    await Promise.allSettled([...this.accountOpLocks.values()]);
    await this.writeQueue;
  }
}
