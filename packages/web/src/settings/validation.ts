import {
  ConnectionProfileSchema,
  CHAT_PROVIDER_IDS,
  normalizeRelayWebSocketBaseUrl,
  type ConnectionMode,
  type ConnectionProfile,
  type DaemonConfigPatch,
  type ProviderCommandOverride,
  type ProviderConfigPatch,
  type ChatSessionProvider,
  type RedactedDaemonConfig,
} from "@gomsoon/protocol";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

export interface DaemonDraftInput {
  host: string;
  port: string;
  catalogRefreshTimeoutMs: string;
  relayUrl: string;
}

export interface DaemonDraftErrors {
  host?: string;
  port?: string;
  catalogRefreshTimeoutMs?: string;
  relayUrl?: string;
}

export function validateWebUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
      return "URL must start with http://, https://, ws://, or wss://";
    }
    if (parsed.username || parsed.password) {
      return "URL must not include embedded credentials";
    }
    return null;
  } catch {
    return "Enter a valid URL (for example https://relay.gomsoon.dev)";
  }
}

export function validateDaemonDraft(input: DaemonDraftInput): DaemonDraftErrors {
  const errors: DaemonDraftErrors = {};
  if (!input.host.trim()) {
    errors.host = "Bind host cannot be empty";
  }

  const portNum = Number(input.port);
  if (!input.port.trim() || !Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
    errors.port = "Port must be an integer between 0 and 65535";
  }

  const timeoutNum = Number(input.catalogRefreshTimeoutMs);
  if (
    !input.catalogRefreshTimeoutMs.trim() ||
    !Number.isInteger(timeoutNum) ||
    timeoutNum <= 0
  ) {
    errors.catalogRefreshTimeoutMs = "Timeout must be a positive integer in milliseconds";
  }

  const trimmedRelay = input.relayUrl.trim();
  if (trimmedRelay) {
    try {
      normalizeRelayWebSocketBaseUrl(trimmedRelay);
    } catch (err) {
      errors.relayUrl =
        err instanceof Error
          ? err.message
          : "Enter a valid wss:// or https:// relay URL (ws:// allowed on localhost only)";
    }
  }

  return errors;
}

export function validateEnvKey(key: string): string | null {
  const trimmed = key.trim();
  if (!trimmed) return "Environment variable name is required";
  if (!ENV_KEY_RE.test(trimmed)) {
    return "Use letters, numbers, and underscores only (must not start with a number)";
  }
  return null;
}

export function normalizeProfileId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export interface AgentProfileDraftErrors {
  id?: string;
  name?: string;
}

export function validateAgentProfileDraft(input: {
  id: string;
  name: string;
  provider: ChatSessionProvider;
}): AgentProfileDraftErrors {
  const errors: AgentProfileDraftErrors = {};
  if (!input.id.trim()) errors.id = "Profile ID is required";
  if (!input.name.trim()) errors.name = "Profile name is required";
  return errors;
}

export interface ConnectionProfileDraftErrors {
  name?: string;
  url?: string;
}

export function validateConnectionProfileDraft(input: {
  name: string;
  mode: ConnectionMode;
  url: string;
}): ConnectionProfileDraftErrors {
  const errors: ConnectionProfileDraftErrors = {};
  if (!input.name.trim()) errors.name = "Profile name is required";
  if (!input.url.trim()) {
    errors.url = "Connection URL is required";
  } else if (input.mode === "relay") {
    try {
      normalizeRelayWebSocketBaseUrl(input.url);
    } catch (err) {
      errors.url =
        err instanceof Error
          ? err.message
          : "Enter a valid wss:// or https:// relay URL (ws:// allowed on localhost only)";
    }
  } else {
    const urlErr = validateWebUrl(input.url);
    if (urlErr) errors.url = urlErr;
  }
  return errors;
}

export const CONNECTION_PROFILES_STORAGE_KEY = "gomsoon.connectionProfiles.v1";

export function parseConnectionProfilesJson(raw: string | null): ConnectionProfile[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: ConnectionProfile[] = [];
    for (const entry of parsed) {
      const result = ConnectionProfileSchema.safeParse(entry);
      if (result.success) valid.push(result.data);
    }
    return valid;
  } catch {
    return [];
  }
}

function quoteCommandToken(token: string): string {
  if (!/[\s"'\\]/.test(token)) return token;
  return `"${token.replace(/(["\\])/g, "\\$1")}"`;
}

export function formatCommandOverride(command: ProviderCommandOverride | undefined): string {
  if (!command) return "";
  if (Array.isArray(command)) {
    return command.map(quoteCommandToken).join(" ");
  }
  return quoteCommandToken(command);
}

export function parseCommandOverrideInput(raw: string): ProviderCommandOverride | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping) current += "\\";
  if (current.length > 0) tokens.push(current);

  if (tokens.length === 0) return null;
  return tokens.length === 1 ? tokens[0]! : tokens;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export interface BuildConfigDiffPatchInput {
  host: string;
  port: number;
  appendSystemPrompt: string;
  resumeOnStartup?: boolean;
  agentToolsEnabled: boolean;
  catalogRefreshTimeoutMs: number;
  relayUrl: string;
  providerEnabled: Record<ChatSessionProvider, boolean>;
  providerCommand: Record<ChatSessionProvider, string>;
  providerEnvChanges: Record<ChatSessionProvider, Record<string, string | null>>;
  providerUnsetEnv: Record<ChatSessionProvider, string[]>;
  baseline: RedactedDaemonConfig;
}

export function buildConfigDiffPatch(input: BuildConfigDiffPatchInput): DaemonConfigPatch {
  const patch: DaemonConfigPatch = {};
  const trimmedHost = input.host.trim();
  if (trimmedHost !== input.baseline.host) {
    patch.host = trimmedHost;
  }
  if (input.port !== input.baseline.port) {
    patch.port = input.port;
  }
  if (input.appendSystemPrompt !== input.baseline.appendSystemPrompt) {
    patch.appendSystemPrompt = input.appendSystemPrompt;
  }
  if (input.resumeOnStartup !== undefined && input.resumeOnStartup !== (input.baseline.resumeOnStartup ?? true)) {
    patch.resumeOnStartup = input.resumeOnStartup;
  }
  if (input.agentToolsEnabled !== input.baseline.agentTools.enabled) {
    patch.agentTools = { enabled: input.agentToolsEnabled };
  }
  if (input.catalogRefreshTimeoutMs !== input.baseline.catalogRefreshTimeoutMs) {
    patch.catalogRefreshTimeoutMs = input.catalogRefreshTimeoutMs;
  }

  const trimmedRelay = input.relayUrl.trim();
  const baseRelay = input.baseline.relayUrl ?? "";
  if (trimmedRelay !== baseRelay) {
    patch.relayUrl = trimmedRelay ? trimmedRelay : null;
  }

  const providersPatch: Partial<Record<ChatSessionProvider, ProviderConfigPatch>> = {};
  for (const pid of CHAT_PROVIDER_IDS) {
    const baseProv = input.baseline.providers[pid];
    const baseEnabled = baseProv?.enabled ?? true;
    const baseCmd = formatCommandOverride(baseProv?.command);
    const baseUnset = baseProv?.unsetEnv ?? [];

    const nextPatch: ProviderConfigPatch = {};
    let changed = false;

    if (input.providerEnabled[pid] !== baseEnabled) {
      nextPatch.enabled = input.providerEnabled[pid];
      changed = true;
    }

    const nextCmd = input.providerCommand[pid].trim();
    if (nextCmd !== baseCmd) {
      nextPatch.command = parseCommandOverrideInput(nextCmd);
      changed = true;
    }

    const envDelta = input.providerEnvChanges[pid];
    if (Object.keys(envDelta).length > 0) {
      nextPatch.env = { ...envDelta };
      changed = true;
    }

    if (!sameStringArray(input.providerUnsetEnv[pid], baseUnset)) {
      nextPatch.unsetEnv = [...input.providerUnsetEnv[pid]];
      changed = true;
    }

    if (changed) {
      providersPatch[pid] = nextPatch;
    }
  }

  if (Object.keys(providersPatch).length > 0) {
    patch.providers = providersPatch;
  }

  return patch;
}
