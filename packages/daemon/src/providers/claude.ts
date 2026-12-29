import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ModelDescriptorSchema, type ModelDescriptor } from "@gomsoon/protocol";
import { ProviderAdapterError } from "./errors.js";
import {
  composeAgentSystemPrompt,
  createProviderEnv,
  isRecord,
  resolveExecutablePath,
  resolveProviderCommand,
} from "./launch-config.js";
import {
  createTimeoutSignal,
  hasChildExited,
  NdjsonProcessClient,
  terminateChildProcess,
} from "./ndjson-rpc.js";
import type {
  BuildProviderLaunchOptions,
  ProviderAdapter,
  ProviderDiscoveryOptions,
  ProviderDiscoveryResult,
  ProviderLaunchSpec,
} from "./types.js";

const DEFAULT_CLAUDE_DISCOVERY_TIMEOUT_MS = 10_000;
// Give Claude Code time to finish any OAuth refresh after stdin closes.
const CLAUDE_EXIT_GRACE_MS = 60_000;
// Each answer takes milliseconds. A CLI that stays silent must not hold up the model list.
const DEFAULTS_TIMEOUT_MS = 2_000;
const DISCOVERY_CWD_PREFIX = "gomsoon-claude-discovery-";
const PLACEHOLDER_MODEL_IDS = new Set(["<synthetic>"]);

const CLAUDE_SETTINGS_MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
] as const;

interface RawClaudeModel {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

function parseRawClaudeModels(rawModels: unknown): RawClaudeModel[] {
  if (!Array.isArray(rawModels)) {
    throw new ProviderAdapterError({
      code: "catalog_parse_error",
      provider: "claude",
      message: "Invalid Claude model catalog payload: expected array",
    });
  }

  return rawModels.map((item, index) => {
    if (!isRecord(item) || typeof item["value"] !== "string" || item["value"].length === 0) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "claude",
        message: `Invalid Claude model entry at index ${index}: missing non-empty 'value'`,
      });
    }
    const resolvedModel = item["resolvedModel"];
    if (resolvedModel !== undefined && (typeof resolvedModel !== "string" || resolvedModel.length === 0)) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "claude",
        message: `Invalid Claude model entry at index ${index}: invalid 'resolvedModel'`,
      });
    }
    const supportedEffortLevels = item["supportedEffortLevels"];
    if (
      supportedEffortLevels !== undefined &&
      (!Array.isArray(supportedEffortLevels) ||
        supportedEffortLevels.some((level) => typeof level !== "string" || level.length === 0))
    ) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "claude",
        message: `Invalid Claude model entry at index ${index}: invalid 'supportedEffortLevels'`,
      });
    }
    return {
      value: item["value"],
      resolvedModel: typeof resolvedModel === "string" ? resolvedModel : undefined,
      displayName: typeof item["displayName"] === "string" ? item["displayName"] : undefined,
      description: typeof item["description"] === "string" ? item["description"] : undefined,
      supportsEffort:
        typeof item["supportsEffort"] === "boolean" ? item["supportsEffort"] : undefined,
      supportedEffortLevels: supportedEffortLevels as string[] | undefined,
      supportsFastMode: item["supportsFastMode"] === true,
      supportsAutoMode:
        typeof item["supportsAutoMode"] === "boolean" ? item["supportsAutoMode"] : undefined,
    };
  });
}

/** The short name with its version, which Claude Code gives at the start of the description. */
function modelName({ displayName, description }: RawClaudeModel): string | undefined {
  const name = displayName?.trim();
  const versioned = description?.split(" · ")[0]?.trim();
  return name && versioned && versioned.startsWith(`${name} `) && /^[\d.]+$/.test(versioned.slice(name.length + 1))
    ? versioned
    : name;
}

export function parseClaudeControlModels(rawModels: unknown): ModelDescriptor[] {
  const entries = parseRawClaudeModels(rawModels);

  const byId = new Map<string, ModelDescriptor>();
  const defaultAliasTarget = new Set<string>();

  for (const entry of entries) {
    const id = (entry.resolvedModel ?? entry.value).trim();
    if (id.length === 0 || PLACEHOLDER_MODEL_IDS.has(id)) {
      continue;
    }

    const isDefaultEntry = entry.value === "default";
    if (isDefaultEntry) {
      defaultAliasTarget.add(id);
    }

    const reasoningLevels = entry.supportedEffortLevels ?? [];
    const supportsReasoningEffort =
      entry.supportsEffort ?? reasoningLevels.length > 0;
    const label = modelName(entry) || id;
    const aliases = isDefaultEntry || entry.value === id ? undefined : [entry.value];

    const speed = entry.supportsFastMode ? { speeds: [{ id: "fast", label: "Fast" }] } : {};
    const existing = byId.get(id);
    if (!existing) {
      byId.set(
        id,
        ModelDescriptorSchema.parse({
          id,
          label,
          provider: "claude",
          description: entry.description,
          isDefault: isDefaultEntry,
          supportsReasoningEffort,
          reasoningLevels,
          ...speed,
          aliases,
          supportsAutoMode: entry.supportsAutoMode,
        }),
      );
      continue;
    }

    // Prefer the concrete entry's label/description over the generic "Default (recommended)" alias.
    const nextLabel = !isDefaultEntry && existing.isDefault ? label : existing.label;
    const nextDescription =
      (!isDefaultEntry && entry.description) || existing.description || entry.description;
    const nextLevels =
      existing.reasoningLevels.length >= reasoningLevels.length
        ? existing.reasoningLevels
        : reasoningLevels;

    byId.set(
      id,
      ModelDescriptorSchema.parse({
        ...existing,
        ...speed,
        label: nextLabel,
        description: nextDescription,
        isDefault: existing.isDefault || defaultAliasTarget.has(id),
        supportsReasoningEffort: existing.supportsReasoningEffort || supportsReasoningEffort,
        reasoningLevels: nextLevels,
        aliases: aliases ? [...(existing.aliases ?? []), ...aliases] : existing.aliases,
        supportsAutoMode: existing.supportsAutoMode ?? entry.supportsAutoMode,
      }),
    );
  }

  return [...byId.values()];
}

export async function readClaudeSettingsModels(configDir: string): Promise<ModelDescriptor[]> {
  const settingsPath = join(configDir, "settings.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(settingsPath, "utf8"));
  } catch {
    return [];
  }

  if (!isRecord(parsed)) {
    return [];
  }

  const seen = new Set<string>();
  const models: ModelDescriptor[] = [];

  const addModel = (value: unknown, sourceKey: string): void => {
    if (typeof value !== "string") {
      return;
    }
    const id = value.trim();
    if (id.length === 0 || PLACEHOLDER_MODEL_IDS.has(id) || seen.has(id)) {
      return;
    }
    seen.add(id);
    models.push(
      ModelDescriptorSchema.parse({
        id,
        label: id,
        provider: "claude",
        description: `From Claude settings.json (${sourceKey})`,
      }),
    );
  };

  addModel(parsed["model"], "model");

  if (isRecord(parsed["env"])) {
    for (const envKey of CLAUDE_SETTINGS_MODEL_ENV_KEYS) {
      addModel(parsed["env"][envKey], `env.${envKey}`);
    }
  }

  return models;
}

function mergeClaudeSettingsModels(
  discovered: ModelDescriptor[],
  settingsModels: ModelDescriptor[],
): ModelDescriptor[] {
  if (settingsModels.length === 0) {
    return discovered;
  }
  const seen = new Set(discovered.map((m) => m.id));
  const merged = [...discovered];
  for (const model of settingsModels) {
    if (!seen.has(model.id)) {
      seen.add(model.id);
      merged.push(model);
    }
  }
  return merged;
}

/**
 * Marks the model Claude Code starts with and the effort it runs each model at, which its catalog
 * leaves out. A CLI that cannot say leaves the catalog as it is.
 */
async function readClaudeDefaults(
  client: NdjsonProcessClient,
  models: ModelDescriptor[],
  signal: AbortSignal,
): Promise<ModelDescriptor[]> {
  const limited = AbortSignal.any([signal, AbortSignal.timeout(DEFAULTS_TIMEOUT_MS)]);
  let sent = 0;
  const ask = async (request: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    const id = `gomsoon-defaults-${++sent}`;
    client.sendRaw({ type: "control_request", request_id: id, request });
    const answer = await client.waitForMessage(
      (msg) =>
        msg["type"] === "control_response" &&
        isRecord(msg["response"]) &&
        msg["response"]["request_id"] === id,
      limited,
    );
    const body = answer["response"];
    if (!isRecord(body) || body["subtype"] === "error") return null;
    return isRecord(body["response"]) ? body["response"] : {};
  };
  const applied = async (): Promise<Record<string, unknown> | null> => {
    const settings = await ask({ subtype: "get_settings" });
    return settings && isRecord(settings["applied"]) ? settings["applied"] : null;
  };
  try {
    const start = await applied();
    if (!start) return models;
    const known = models.some((model) => model.id === start["model"]);
    const result: ModelDescriptor[] = [];
    for (const model of models) {
      const switched = await ask({ subtype: "set_model", model: model.id });
      const effort = switched && (await applied())?.["effort"];
      result.push({
        ...model,
        isDefault: known ? model.id === start["model"] : model.isDefault,
        ...(typeof effort === "string" && model.reasoningLevels.includes(effort)
          ? { defaultReasoningLevel: effort }
          : {}),
      });
    }
    return result;
  } catch {
    return models;
  }
}

async function removeDiscoveryDir(dirPath: string | undefined): Promise<void> {
  if (!dirPath) return;
  try {
    await rm(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Best-effort temp directory cleanup.
  }
}

export class ClaudeProviderAdapter implements ProviderAdapter {
  readonly id = "claude" as const;
  private disposed = false;
  private readonly exitingDiscoveries = new Map<
    ChildProcessWithoutNullStreams,
    () => Promise<void>
  >();

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const resolvedCommand = resolveProviderCommand("claude", options.config);
    const env = createProviderEnv("claude", options.config, {
      baseEnv: options.baseEnv,
      account: options.account,
    });
    const binaryPath = await resolveExecutablePath(resolvedCommand.binary, env);
    if (!binaryPath) {
      throw new ProviderAdapterError({
        code: "binary_not_found",
        provider: "claude",
        message: `Executable '${resolvedCommand.binary}' not found`,
      });
    }

    const timeoutMs =
      options.timeoutMs ??
      options.config.catalogRefreshTimeoutMs ??
      DEFAULT_CLAUDE_DISCOVERY_TIMEOUT_MS;
    const { signal, cleanup } = createTimeoutSignal(timeoutMs, options.signal);

    let discoveryCwd: string | undefined;
    let client: NdjsonProcessClient | undefined;

    try {
      discoveryCwd = await mkdtemp(join(tmpdir(), DISCOVERY_CWD_PREFIX));
      const args = [
        ...resolvedCommand.prefixArgs,
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--tools",
        "",
        "--setting-sources",
        "user",
        "--settings",
        '{"disableAllHooks":true}',
      ];

      client = new NdjsonProcessClient({
        provider: "claude",
        command: binaryPath,
        args,
        cwd: discoveryCwd,
        env,
      });

      const requestId = "gomsoon-init";
      client.sendRaw({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "initialize" },
      });

      const responseMsg = await client.waitForMessage(
        (msg) =>
          msg["type"] === "control_response" &&
          isRecord(msg["response"]) &&
          msg["response"]["request_id"] === requestId,
        signal,
      );

      const responseBody = responseMsg["response"];
      if (!isRecord(responseBody)) {
        throw new ProviderAdapterError({
          code: "protocol_error",
          provider: "claude",
          message: "Claude initialize control_response missing response payload",
        });
      }

      if (responseBody["subtype"] === "error") {
        const errText =
          typeof responseBody["error"] === "string"
            ? responseBody["error"]
            : "Claude CLI rejected initialize request";
        throw new ProviderAdapterError({
          code: "protocol_error",
          provider: "claude",
          message: errText,
          stderr: client.stderr || undefined,
        });
      }

      const inner = responseBody["response"];
      if (!isRecord(inner)) {
        throw new ProviderAdapterError({
          code: "catalog_parse_error",
          provider: "claude",
          message: "Claude initialize response missing inner response object",
        });
      }

      const discoveredModels = parseClaudeControlModels(inner["models"]);
      // SDK sessions opt in per launch. Other reasons indicate an account or policy restriction.
      if (inner.fast_mode_disabled_reason && inner.fast_mode_disabled_reason !== "sdk_opt_in_required") {
        for (const model of discoveredModels) delete model.speeds;
      }
      const claudeConfigDir = env["CLAUDE_CONFIG_DIR"]?.trim() || join(homedir(), ".claude");
      const settingsModels = await readClaudeSettingsModels(claudeConfigDir);

      return {
        binaryPath,
        models: await readClaudeDefaults(
          client,
          mergeClaudeSettingsModels(discoveredModels, settingsModels),
          signal,
        ),
      };
    } finally {
      cleanup();
      if (client) {
        try {
          client.child.stdin.end();
        } catch {
          // Ignore closed stdin.
        }
        // Grant exit grace even on timeout/error while daemon is live
        // so an in-flight OAuth token rotation is not killed mid-write.
        if (!this.disposed && discoveryCwd && !hasChildExited(client.child)) {
          this.letDiscoveryExit(client.child, discoveryCwd);
        } else {
          await terminateChildProcess(client.child);
          await removeDiscoveryDir(discoveryCwd);
        }
      } else {
        await removeDiscoveryDir(discoveryCwd);
      }
    }
  }

  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec {
    const resolvedCommand = resolveProviderCommand("claude", options.config);
    const env = createProviderEnv("claude", options.config, {
      baseEnv: options.baseEnv,
      account: options.account,
    });
    const model = options.model ?? options.profile?.model;
    const modeId = options.modeId ?? options.profile?.modeId;
    const reasoningEffort = options.reasoningEffort ?? options.profile?.reasoningEffort;
    const composedSystemPrompt = composeAgentSystemPrompt({
      systemPrompt: options.systemPrompt ?? options.profile?.systemPrompt,
      profileAppendSystemPrompt: options.profile?.appendSystemPrompt,
      daemonAppendSystemPrompt: options.config.appendSystemPrompt,
      extraAppendSystemPrompt: options.appendSystemPrompt,
    });

    const args = [...resolvedCommand.prefixArgs];
    if (model) {
      args.push("--model", model);
    }
    if (reasoningEffort) {
      args.push("--effort", reasoningEffort);
    }
    if (modeId) {
      args.push("--permission-mode", modeId);
    }
    if (composedSystemPrompt) {
      args.push("--append-system-prompt", composedSystemPrompt);
    }

    const protocolParams: Record<string, unknown> = {};
    if (options.profile?.options) {
      protocolParams["options"] = options.profile.options;
    }

    return {
      provider: "claude",
      ...(options.account ? { accountId: options.account.accountId } : {}),
      command: resolvedCommand.binary,
      args,
      env,
      model,
      modeId,
      reasoningEffort,
      composedSystemPrompt,
      supportsAppendSystemPrompt: true,
      systemPromptDelivery: "cli_flag",
      profileId: options.profile?.id,
      ...(Object.keys(protocolParams).length > 0 ? { protocolParams } : {}),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const killers = [...this.exitingDiscoveries.values()];
    await Promise.all(killers.map((kill) => kill()));
  }

  private letDiscoveryExit(
    child: ChildProcessWithoutNullStreams,
    discoveryCwd: string,
  ): void {
    let retiring: Promise<void> | undefined;

    const disarm = () => {
      clearTimeout(graceTimer);
      child.off("exit", onExit);
    };

    const track = (work: Promise<void>): Promise<void> => {
      retiring = work.finally(() => {
        this.exitingDiscoveries.delete(child);
      });
      return retiring;
    };

    const onExit = () => {
      if (retiring) return;
      disarm();
      void track(removeDiscoveryDir(discoveryCwd));
    };

    const kill = (): Promise<void> => {
      if (retiring) return retiring;
      disarm();
      return track(
        terminateChildProcess(child).finally(() => removeDiscoveryDir(discoveryCwd)),
      );
    };

    const graceTimer = setTimeout(() => {
      void kill().catch(() => {});
    }, CLAUDE_EXIT_GRACE_MS);
    graceTimer.unref();

    child.once("exit", onExit);
    this.exitingDiscoveries.set(child, kill);
  }
}
