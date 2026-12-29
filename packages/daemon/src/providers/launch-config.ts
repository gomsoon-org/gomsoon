import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import {
  ModelDescriptorSchema,
  isSensitiveEnvKey,
  type DaemonConfig,
  type ModelDescriptor,
  type ProviderConfig,
  type ChatSessionProvider,
  type ProviderProfileModel,
} from "@gomsoon/protocol";
import type { ProviderAccountLaunchOverride } from "./types.js";

export const DEFAULT_PROVIDER_BINARIES: Readonly<Record<ChatSessionProvider, string>> = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  antigravity: "agy",
  pi: "pi",
  muse: "muse",
  "mistral-vibe": "vibe-acp",
  copilot: "copilot",
  fx: "fx",
  opencode: "opencode",
};

// Parent session identifiers that must not leak into spawned provider CLIs.
const PARENT_SESSION_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_AGENT_SDK_VERSION",
] as const;

/** Adds folders behind the PATH entries, so that anything the user put on PATH still comes first. */
export function withPathFallbacks(env: Record<string, string>, folders: readonly string[]): Record<string, string> {
  const current = env["PATH"] ?? "";
  const entries = current.split(delimiter).filter(Boolean);
  const missing = folders.filter((folder) => !entries.includes(folder));
  return missing.length ? { ...env, PATH: [...(entries.length ? [current] : []), ...missing].join(delimiter) } : env;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function collectProviderSecretValues(
  provider: ChatSessionProvider,
  config: Pick<DaemonConfig, "providerEnv" | "providers">,
  baseEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string" && value.length > 0 && isSensitiveEnvKey(key)) {
      values.push(value);
    }
  }
  const legacyEnv = config.providerEnv?.[provider];
  if (legacyEnv) {
    for (const value of Object.values(legacyEnv)) {
      if (value.length > 0) values.push(value);
    }
  }
  const providerEnv = config.providers?.[provider]?.env;
  if (providerEnv) {
    for (const value of Object.values(providerEnv)) {
      if (value.length > 0) values.push(value);
    }
  }
  return values;
}

/**
 * The secrets of every provider, for text that one of them wrote and another is sent. An ordinary
 * setting, such as `1` or `true`, is left out unless its name says it is a secret: taking it out
 * would spoil the text.
 */
export function collectAllSecretValues(
  config: Pick<DaemonConfig, "providerEnv" | "providers">,
  baseEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const values = new Set<string>();
  const environments = [
    ...Object.values(config.providerEnv ?? {}),
    ...Object.values(config.providers ?? {}).map((provider) => provider?.env),
  ];
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value && isSensitiveEnvKey(key)) values.add(value);
  }
  for (const env of environments) {
    for (const [key, value] of Object.entries(env ?? {})) {
      if (value && (isSensitiveEnvKey(key) || value.length >= 8)) values.add(value);
    }
  }
  return [...values];
}

export interface ResolvedProviderCommand {
  binary: string;
  prefixArgs: string[];
  source: "default" | "override";
}

export function resolveProviderCommand(
  provider: ChatSessionProvider,
  config: Pick<DaemonConfig, "providers">,
): ResolvedProviderCommand {
  const override = config.providers?.[provider]?.command;
  if (typeof override === "string") {
    return {
      binary: override,
      prefixArgs: [],
      source: "override",
    };
  }
  if (Array.isArray(override) && override.length > 0) {
    const [binary, ...prefixArgs] = override;
    return {
      binary: binary!,
      prefixArgs,
      source: "override",
    };
  }
  return {
    binary: DEFAULT_PROVIDER_BINARIES[provider],
    prefixArgs: [],
    source: "default",
  };
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) {
      return false;
    }
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

export async function resolveExecutablePath(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const trimmed = binary.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (isAbsolute(trimmed) || hasPathSeparator(trimmed)) {
    const candidate = resolve(trimmed);
    return (await isExecutableFile(candidate)) ? candidate : null;
  }

  const pathValue = env["PATH"] ?? env["Path"] ?? "";
  if (pathValue.length === 0) {
    return null;
  }

  const dirs = pathValue.split(delimiter).filter((entry) => entry.length > 0);
  const extensions =
    platform === "win32"
      ? (env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter((ext) => ext.length > 0)
      : [""];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = join(dir, `${trimmed}${ext}`);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export interface CreateProviderEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  account?: ProviderAccountLaunchOverride;
  overlays?: Array<Record<string, string | undefined> | undefined>;
}

export function createProviderEnv(
  provider: ChatSessionProvider,
  config: Pick<DaemonConfig, "providerEnv" | "providers">,
  options: CreateProviderEnvOptions = {},
): Record<string, string> {
  const sourceEnv = options.baseEnv ?? process.env;
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }

  for (const key of PARENT_SESSION_ENV_VARS) {
    delete result[key];
  }

  const providerConfig = config.providers?.[provider];
  for (const key of providerConfig?.unsetEnv ?? []) {
    delete result[key];
  }

  const legacyEnv = config.providerEnv?.[provider];
  if (legacyEnv) {
    for (const [key, value] of Object.entries(legacyEnv)) {
      result[key] = value;
    }
  }

  if (providerConfig?.env) {
    for (const [key, value] of Object.entries(providerConfig.env)) {
      result[key] = value;
    }
  }

  if (options.account) {
    for (const key of options.account.unsetEnv) {
      delete result[key];
    }
    for (const prefix of options.account.unsetEnvPrefixes ?? []) {
      for (const existingKey of Object.keys(result)) {
        if (existingKey.startsWith(prefix)) {
          delete result[existingKey];
        }
      }
    }
    for (const [key, value] of Object.entries(options.account.env)) {
      result[key] = value;
    }
  }

  for (const overlay of options.overlays ?? []) {
    if (!overlay) continue;
    for (const [key, value] of Object.entries(overlay)) {
      if (value === undefined) {
        delete result[key];
      } else {
        result[key] = value;
      }
    }
  }

  return result;
}

export function composeSystemPromptParts(
  ...parts: Array<string | null | undefined>
): string | undefined {
  const composed = parts
    .map((part) => part?.trim())
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n\n");

  return composed.length > 0 ? composed : undefined;
}

export interface ComposeAgentSystemPromptInput {
  systemPrompt?: string;
  profileAppendSystemPrompt?: string;
  daemonAppendSystemPrompt?: string;
  extraAppendSystemPrompt?: string;
}

export function composeAgentSystemPrompt(
  input: ComposeAgentSystemPromptInput,
): string | undefined {
  return composeSystemPromptParts(
    input.systemPrompt,
    input.profileAppendSystemPrompt,
    input.daemonAppendSystemPrompt,
    input.extraAppendSystemPrompt,
  );
}

function toModelDescriptor(
  provider: ChatSessionProvider,
  entry: ProviderProfileModel,
): ModelDescriptor {
  const reasoningLevels = entry.reasoningLevels ?? [];
  const supportsReasoningEffort =
    entry.supportsReasoningEffort ?? reasoningLevels.length > 0;
  return ModelDescriptorSchema.parse({
    id: entry.id,
    label: entry.label ?? entry.id,
    provider,
    description: entry.description,
    isDefault: entry.isDefault ?? false,
    supportsReasoningEffort,
    reasoningLevels,
    reasoningLabels: entry.reasoningLabels,
    defaultReasoningLevel: entry.defaultReasoningLevel,
  });
}

export function applyConfiguredModels(
  provider: ChatSessionProvider,
  discovered: ModelDescriptor[],
  providerConfig?: ProviderConfig,
): ModelDescriptor[] {
  const base =
    providerConfig?.models !== undefined && providerConfig.models.length > 0
      ? providerConfig.models.map((entry) => toModelDescriptor(provider, entry))
      : [...discovered];

  const additional = providerConfig?.additionalModels ?? [];
  if (additional.length === 0) {
    return base;
  }

  const seen = new Set(base.map((model) => model.id));
  const merged = [...base];
  for (const entry of additional) {
    if (seen.has(entry.id)) {
      continue;
    }
    seen.add(entry.id);
    merged.push(toModelDescriptor(provider, entry));
  }
  return merged;
}
