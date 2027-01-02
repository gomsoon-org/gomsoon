import { userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { PROVIDER_IDS, type AccountKind, type ProviderId } from "@gomsoon/protocol";
import type { ProviderAccountLaunchOverride } from "../providers/types.js";

export const CLAUDE_AMBIENT_UNSET_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_CODE_RETRY_WATCHDOG",
] as const;

export const CLAUDE_AMBIENT_UNSET_PREFIXES = [
  "CLAUDE_CODE_USE_",
  "ANTHROPIC_FOUNDRY_",
] as const;

export const CODEX_AMBIENT_UNSET_ENV = [
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "CODEX_SQLITE_HOME",
  "CODEX_PROFILE",
  "OPENAI_FEDERATION_RULE_ID",
  "OPENAI_IDENTITY_TOKEN_FILE",
  "OPENAI_IDENTITY_TOKEN_SOURCE",
  "OPENAI_BASE_URL",
  "CHATGPT_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_ORGANIZATION",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT",
  "OPENAI_PROJECT_ID",
] as const;

export const GEMINI_AMBIENT_UNSET_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_VERTEX_BASE_URL",
  "CODE_ASSIST_ENDPOINT",
  "GOOGLE_GENAI_USE_GCA",
  "GOOGLE_CLOUD_ACCESS_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUD_SHELL",
  "GEMINI_CLI_USE_COMPUTE_ADC",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT_ID",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
  "GEMINI_CLI_SYSTEM_DEFAULTS_PATH",
] as const;

const PROVIDER_HOME_ENV_KEYS: Readonly<Partial<Record<ProviderId, string>>> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  gemini: "GEMINI_CLI_HOME",
};

export const VENDOR_AMBIENT_UNSET_ENV: Readonly<Record<ProviderId, readonly string[]>> = {
  claude: CLAUDE_AMBIENT_UNSET_ENV,
  codex: CODEX_AMBIENT_UNSET_ENV,
  antigravity: GEMINI_AMBIENT_UNSET_ENV,
  gemini: GEMINI_AMBIENT_UNSET_ENV,
};

export const VENDOR_AMBIENT_UNSET_PREFIXES: Readonly<Record<ProviderId, readonly string[]>> = {
  claude: CLAUDE_AMBIENT_UNSET_PREFIXES,
  codex: [],
  antigravity: [],
  gemini: [],
};

export function isAmbientStrippedEnvKey(provider: ProviderId, key: string): boolean {
  if (VENDOR_AMBIENT_UNSET_ENV[provider].includes(key)) {
    return true;
  }
  return VENDOR_AMBIENT_UNSET_PREFIXES[provider].some((prefix) => key.startsWith(prefix));
}

export interface BuildAccountLaunchOverrideInput {
  accountId: string;
  provider: ProviderId;
  kind: AccountKind;
  isolatedDir?: string;
  customDefaultDir?: string;
  customUserHome?: string;
}

export function buildAccountLaunchOverride(
  input: BuildAccountLaunchOverrideInput,
): ProviderAccountLaunchOverride {
  // Strip ambient credentials/cloud overrides across ALL vendors plus other vendors' CLI home
  // vars so an isolated account never inherits host secrets from another provider.
  const unsetSet = new Set<string>();
  const prefixSet = new Set<string>();
  for (const vendor of PROVIDER_IDS) {
    for (const key of VENDOR_AMBIENT_UNSET_ENV[vendor]) {
      unsetSet.add(key);
    }
    for (const prefix of VENDOR_AMBIENT_UNSET_PREFIXES[vendor]) {
      prefixSet.add(prefix);
    }
    const homeKey = PROVIDER_HOME_ENV_KEYS[vendor];
    if (vendor !== input.provider && homeKey) unsetSet.add(homeKey);
  }

  const env: Record<string, string> = {};

  if (input.kind === "isolated") {
    if (!input.isolatedDir) {
      throw new Error(
        `Isolated account '${input.accountId}' for '${input.provider}' requires an absolute isolatedDir`,
      );
    }
    if (input.provider === "claude") {
      env["CLAUDE_CONFIG_DIR"] = input.isolatedDir;
    } else if (input.provider === "codex") {
      env["CODEX_HOME"] = input.isolatedDir;
    } else if (input.provider === "antigravity") {
      // Isolated HOME has no macOS Library/Keychains; force file storage so agy never triggers
      // the macOS "Keychain Not Found / Reset To Defaults" dialog on login, refresh, or logout.
      env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1";
    } else if (input.provider === "gemini") {
      env["GEMINI_CLI_HOME"] = input.isolatedDir;
      env["GEMINI_FORCE_FILE_STORAGE"] = "true";
      unsetSet.add("GEMINI_FORCE_ENCRYPTED_FILE_STORAGE");
    }
  } else {
    // Default CLI login: avoid forcing CLAUDE_CONFIG_DIR/CODEX_HOME/GEMINI_CLI_HOME onto the
    // default host home path (Claude Code hashes macOS Keychain service names when CLAUDE_CONFIG_DIR
    // is set), unless a custom root override is explicitly provided (e.g., in tests).
    if (input.provider === "claude") {
      if (input.customDefaultDir) {
        env["CLAUDE_CONFIG_DIR"] = input.customDefaultDir;
      } else {
        unsetSet.add("CLAUDE_CONFIG_DIR");
      }
    } else if (input.provider === "codex") {
      if (input.customDefaultDir) {
        env["CODEX_HOME"] = input.customDefaultDir;
      } else {
        unsetSet.add("CODEX_HOME");
      }
    } else if (input.provider === "gemini") {
      if (input.customDefaultDir) {
        env["GEMINI_CLI_HOME"] = input.customDefaultDir;
      } else {
        unsetSet.add("GEMINI_CLI_HOME");
      }
    }
  }

  const agyHome = input.kind === "isolated" ? input.isolatedDir : input.customDefaultDir;
  // agy commands without a --gemini-dir flag, such as `usage`, find the account through HOME.
  // Chat turns pass the flag and put the user's HOME back (see agyTurnEnv).
  if (input.provider === "antigravity" && agyHome) env["HOME"] = agyHome;
  return {
    ...(input.provider === "antigravity" && agyHome ? { agyHome } : {}),
    ...(input.customUserHome ? { customUserHome: input.customUserHome } : {}),
    accountId: input.accountId,
    kind: input.kind,
    env,
    unsetEnv: [...unsetSet],
    unsetEnvPrefixes: [...prefixSet],
  };
}

const CHILD_SESSION_ENV_KEYS = [
  "GOMSOON_SESSION_ID",
  "GOMSOON_WORKSPACE_ID",
  "GOMSOON_MCP_TOKEN",
  "GOMSOON_CONFIRM_SOCKET",
  "GOMSOON_CONFIRM_TOKEN",
] as const;

/** Marks a turn on an additional account that runs in the user's own HOME. */
export const ACCOUNT_DIR_ENV_KEY = "GOMSOON_ACCOUNT_DIR";

const ISOLATED_ONLY_ENV_KEYS = [
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "GEMINI_FORCE_FILE_STORAGE",
] as const;

export interface SanitizeHostStartupEnvOptions {
  realHomeDir?: string;
}

export interface SanitizeHostStartupEnvResult {
  restoredHome: boolean;
  removedKeys: string[];
}

function defaultRealHomeDir(): string | undefined {
  try {
    const dir = userInfo().homedir;
    return dir && dir.trim().length > 0 ? dir : undefined;
  } catch {
    return undefined;
  }
}

function isWithinAnyDir(candidate: string | undefined, parentDirs: readonly string[]): boolean {
  if (!candidate) return false;
  const resolvedCandidate = resolve(candidate);
  return parentDirs.some((parentDir) => {
    const rel = relative(parentDir, resolvedCandidate);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/**
 * Clean isolated-account and child-session environment variables if Gomsoon Desktop or Daemon
 * was launched from inside one of its own isolated agent sessions (for example, an Antigravity
 * session whose GOMSOON_ACCOUNT_DIR, or HOME in older versions, points at
 * `<gomsoonHome>/accounts/antigravity/<id>`).
 */
export function sanitizeHostStartupEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: SanitizeHostStartupEnvOptions = {},
): SanitizeHostStartupEnvResult {
  const removedKeys: string[] = [];
  const removeKey = (key: string) => {
    if (key in env) {
      delete env[key];
      removedKeys.push(key);
    }
  };

  for (const key of CHILD_SESSION_ENV_KEYS) {
    removeKey(key);
  }

  const realHome = options.realHomeDir ?? defaultRealHomeDir();
  const accountsRoots = [
    ...new Set(
      [
        env["GOMSOON_HOME"]?.trim(),
        realHome ? join(realHome, ".gomsoon") : undefined,
      ]
        .filter((dir): dir is string => Boolean(dir))
        .map((dir) => resolve(dir, "accounts")),
    ),
  ];

  let restoredHome = false;
  // Only a turn sets this key, so it counts whichever GOMSOON_HOME that daemon used.
  let launchedFromIsolatedAccount = ACCOUNT_DIR_ENV_KEY in env;
  removeKey(ACCOUNT_DIR_ENV_KEY);

  if (isWithinAnyDir(env["HOME"], accountsRoots)) {
    launchedFromIsolatedAccount = true;
    if (realHome && !isWithinAnyDir(realHome, accountsRoots)) {
      env["HOME"] = realHome;
      restoredHome = true;
    }
  }

  for (const key of Object.values(PROVIDER_HOME_ENV_KEYS)) {
    if (!key) continue;
    if (isWithinAnyDir(env[key], accountsRoots)) {
      launchedFromIsolatedAccount = true;
      removeKey(key);
    }
  }

  if (launchedFromIsolatedAccount) {
    for (const key of ISOLATED_ONLY_ENV_KEYS) {
      removeKey(key);
    }
  }

  return { restoredHome, removedKeys };
}
