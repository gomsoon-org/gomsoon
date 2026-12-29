import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
import { createTimeoutSignal, NdjsonProcessClient } from "./ndjson-rpc.js";
import type {
  BuildProviderLaunchOptions,
  ProviderAdapter,
  ProviderDiscoveryOptions,
  ProviderDiscoveryResult,
  ProviderLaunchSpec,
} from "./types.js";

const DEFAULT_GEMINI_DISCOVERY_TIMEOUT_MS = 10_000;
// Prevent Gemini CLI from launching an interactive browser sign-in during probes.
const GEMINI_PROBE_ENV: Readonly<Record<string, string>> = {
  NO_BROWSER: "true",
};

interface AcpAvailableModel {
  modelId: string;
  name?: string;
  description?: string | null;
  _meta?: Record<string, unknown>;
}

interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string | null;
  _meta?: Record<string, unknown>;
}

interface AcpConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

function extractReasoningFromMeta(meta: Record<string, unknown> | undefined): {
  levels: string[];
  labels?: Record<string, string>;
  defaultLevel?: string;
} {
  if (!meta) {
    return { levels: [] };
  }

  const candidate =
    meta["reasoningEfforts"] ?? meta["thinkingOptions"] ?? meta["thoughtLevels"];
  if (!Array.isArray(candidate) || candidate.length === 0) {
    return { levels: [] };
  }

  const labels = new Map<string, string>();
  const levels: string[] = [];
  const seen = new Set<string>();
  let defaultLevel: string | undefined;

  for (const item of candidate) {
    if (!isRecord(item)) continue;
    const rawLevel =
      typeof item["id"] === "string"
        ? item["id"]
        : typeof item["value"] === "string"
          ? item["value"]
          : "";
    const level = rawLevel.trim();
    if (!level || seen.has(level)) {
      continue;
    }
    seen.add(level);
    levels.push(level);
    const name = item["name"] ?? item["label"];
    if (typeof name === "string" && name.trim()) labels.set(level, name);
    if (item["default"] === true && !defaultLevel) {
      defaultLevel = level;
    }
  }

  return { levels, labels: Object.fromEntries(labels), defaultLevel };
}

function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new ProviderAdapterError({
      code: "catalog_parse_error",
      provider: "gemini",
      message: "Invalid Gemini ACP session/new payload: 'configOptions' must be an array",
    });
  }

  return raw.map((item, idx) => {
    if (!isRecord(item) || typeof item["id"] !== "string" || item["id"].length === 0) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "gemini",
        message: `Invalid Gemini ACP configOption at index ${idx}`,
      });
    }
    let options: AcpConfigOptionValue[] | undefined;
    if (item["options"] !== undefined) {
      if (!Array.isArray(item["options"])) {
        throw new ProviderAdapterError({
          code: "catalog_parse_error",
          provider: "gemini",
          message: `Invalid Gemini ACP configOption '${item["id"]}': 'options' must be an array`,
        });
      }
      options = item["options"].flatMap((group) =>
        isRecord(group) && Array.isArray(group["options"]) ? group["options"] : [group],
      ).map((opt) => {
        if (!isRecord(opt) || typeof opt["value"] !== "string" || opt["value"].length === 0) {
          throw new ProviderAdapterError({
            code: "catalog_parse_error",
            provider: "gemini",
            message: `Invalid Gemini ACP option value in '${item["id"]}'`,
          });
        }
        return {
          value: opt["value"],
          name: typeof opt["name"] === "string" ? opt["name"] : undefined,
          description:
            typeof opt["description"] === "string" || opt["description"] === null
              ? opt["description"]
              : undefined,
          _meta: isRecord(opt["_meta"]) ? opt["_meta"] : undefined,
        };
      });
    }

    return {
      id: item["id"],
      category: typeof item["category"] === "string" ? item["category"] : undefined,
      currentValue: typeof item["currentValue"] === "string" ? item["currentValue"] : undefined,
      options,
    };
  });
}

export function acpEffort(response: unknown) {
  if (!isRecord(response) || !Array.isArray(response["configOptions"])) return;
  const option = response["configOptions"].find((opt) => isRecord(opt) &&
    (!opt["type"] || opt["type"] === "select") && !["mode", "model", "allow_all"].includes(String(opt["id"])) &&
    (opt["category"] === "thought_level" || opt["category"] === "reasoning" ||
      (!opt["category"] && ["thought_level", "reasoning_effort", "effort", "thinking", "reasoning"].includes(String(opt["id"])))));
  if (!isRecord(option)) return;
  return parseAcpConfigOptions([option])[0];
}

function extractSessionReasoning(thoughtOption?: AcpConfigOption) {
  if (!thoughtOption?.options?.length) {
    return { levels: [] };
  }
  const levels = thoughtOption.options.map((opt) => opt.value);
  const defaultLevel =
    thoughtOption.currentValue && levels.includes(thoughtOption.currentValue)
      ? thoughtOption.currentValue
      : undefined;
  const labels = Object.fromEntries(thoughtOption.options.map(opt => [opt.value, opt.name || opt.value]));
  return { levels, labels, defaultLevel };
}

export function parseGeminiAcpCatalog(rawResponse: unknown): ModelDescriptor[] {
  if (!isRecord(rawResponse)) {
    throw new ProviderAdapterError({
      code: "catalog_parse_error",
      provider: "gemini",
      message: "Invalid Gemini ACP session/new payload: expected object",
    });
  }

  const configOptions = parseAcpConfigOptions(rawResponse["configOptions"]);
  const sessionReasoning = extractSessionReasoning(acpEffort(rawResponse));

  const rawModels = rawResponse["models"];
  if (rawModels !== undefined && rawModels !== null) {
    if (!isRecord(rawModels)) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "gemini",
        message: "Invalid Gemini ACP session/new payload: 'models' must be an object",
      });
    }
    const rawAvailable = rawModels["availableModels"];
    if (rawAvailable !== undefined && !Array.isArray(rawAvailable)) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "gemini",
        message: "Invalid Gemini ACP session/new payload: 'availableModels' must be an array",
      });
    }
    if (Array.isArray(rawAvailable) && rawAvailable.length > 0) {
      const availableModels: AcpAvailableModel[] = rawAvailable.map((entry, idx) => {
        if (!isRecord(entry) || typeof entry["modelId"] !== "string" || entry["modelId"].length === 0) {
          throw new ProviderAdapterError({
            code: "catalog_parse_error",
            provider: "gemini",
            message: `Invalid Gemini ACP model at index ${idx}: missing 'modelId'`,
          });
        }
        return {
          modelId: entry["modelId"],
          name: typeof entry["name"] === "string" ? entry["name"] : undefined,
          description:
            typeof entry["description"] === "string" || entry["description"] === null
              ? entry["description"]
              : undefined,
          _meta: isRecord(entry["_meta"]) ? entry["_meta"] : undefined,
        };
      });

      const currentModelId =
        typeof rawModels["currentModelId"] === "string"
          ? rawModels["currentModelId"]
          : undefined;
      return availableModels.map((entry) => {
        const metaReasoning = extractReasoningFromMeta(entry._meta);
        const levels =
          metaReasoning.levels.length > 0
            ? metaReasoning.levels
            : sessionReasoning.levels;
        const defaultReasoningLevel =
          metaReasoning.levels.length > 0
            ? metaReasoning.defaultLevel
            : sessionReasoning.defaultLevel;

        return ModelDescriptorSchema.parse({
          id: entry.modelId,
          label: entry.name?.trim() || entry.modelId,
          provider: "gemini",
          description: entry.description ?? undefined,
          isDefault: currentModelId !== undefined && entry.modelId === currentModelId,
          supportsReasoningEffort: levels.length > 0,
          reasoningLevels: levels,
          reasoningLabels: metaReasoning.levels.length ? metaReasoning.labels : sessionReasoning.labels,
          defaultReasoningLevel,
        });
      });
    }
  }

  const modelConfigOption = configOptions.find(
    (opt) => opt.category === "model" || opt.id === "model",
  );
  if (!modelConfigOption?.options?.length) {
    return [];
  }

  return modelConfigOption.options.map((opt) => {
    const metaReasoning = extractReasoningFromMeta(opt._meta);
    const levels =
      metaReasoning.levels.length > 0
        ? metaReasoning.levels
        : sessionReasoning.levels;
    const defaultReasoningLevel =
      metaReasoning.levels.length > 0
        ? metaReasoning.defaultLevel
        : sessionReasoning.defaultLevel;

    return ModelDescriptorSchema.parse({
      id: opt.value,
      label: opt.name?.trim() || opt.value,
      provider: "gemini",
      description: opt.description ?? undefined,
      isDefault:
        modelConfigOption.currentValue !== undefined &&
        opt.value === modelConfigOption.currentValue,
      supportsReasoningEffort: levels.length > 0,
      reasoningLevels: levels,
      reasoningLabels: metaReasoning.levels.length ? metaReasoning.labels : sessionReasoning.labels,
      defaultReasoningLevel,
    });
  });
}

/** Query dependent choices only in the disposable discovery session. Never send a prompt. */
export async function discoverAcpModels(client: Pick<NdjsonProcessClient, "request">, session: unknown, signal: AbortSignal) {
  const models = parseGeminiAcpCatalog(session);
  if (!isRecord(session) || typeof session.sessionId !== "string") return models;
  const options = parseAcpConfigOptions(session.configOptions);
  const selector = options.find(o => o.category === "model" || o.id === "model");
  // Metadata alone does not give us a writable option. Read the complete state
  // for each model, even when the initial model has no selector for effort.
  for (const model of models) {
    const initial = selector ? model.id === selector.currentValue : model.isDefault;
    let effort = initial ? acpEffort(session) : undefined;
    if (!selector && !initial) model.effortDiscoveryFailed = true;
    if (selector && !initial) {
      try {
        const result = await client.request("session/set_config_option", {
          sessionId: session.sessionId, configId: selector.id, value: model.id,
        }, { signal, jsonrpc: "2.0" });
        if (isRecord(result) && parseAcpConfigOptions(result.configOptions)
          .some(o => o.id === selector.id && o.currentValue === model.id)) {
          effort = acpEffort(result);
        } else {
          model.effortDiscoveryFailed = true;
        }
      } catch (error) {
        // Keep a saved choice on a partial response. A broken transport still fails discovery.
        if (!signal.aborted && (!(error instanceof ProviderAdapterError) ||
            (error.rpcCode === undefined && error.code !== "catalog_parse_error"))) throw error;
        model.effortDiscoveryFailed = true;
      }
    }
    const current = extractSessionReasoning(effort);
    model.reasoningLevels = current.levels;
    model.supportsReasoningEffort = current.levels.length > 0;
    model.defaultReasoningLevel = current.defaultLevel;
    model.reasoningLabels = current.labels;
  }
  return models;
}

function appendAcpFlag(prefixArgs: string[]): string[] {
  const hasAcpFlag = prefixArgs.some(
    (arg) => arg === "--acp" || arg === "--experimental-acp",
  );
  return hasAcpFlag ? [...prefixArgs] : [...prefixArgs, "--acp"];
}

export class GeminiProviderAdapter implements ProviderAdapter {
  readonly id = "gemini" as const;

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const resolvedCommand = resolveProviderCommand("gemini", options.config);
    const env = createProviderEnv("gemini", options.config, {
      baseEnv: options.baseEnv,
      account: options.account,
      overlays: [GEMINI_PROBE_ENV],
    });
    const binaryPath = await resolveExecutablePath(resolvedCommand.binary, env);
    if (!binaryPath) {
      throw new ProviderAdapterError({
        code: "binary_not_found",
        provider: "gemini",
        message: `Executable '${resolvedCommand.binary}' not found`,
      });
    }

    const timeoutMs =
      options.timeoutMs ??
      options.config.catalogRefreshTimeoutMs ??
      DEFAULT_GEMINI_DISCOVERY_TIMEOUT_MS;
    const { signal, cleanup } = createTimeoutSignal(timeoutMs, options.signal);

    let probeCwd: string | undefined;
    let client: NdjsonProcessClient | undefined;

    try {
      probeCwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "gomsoon-gemini-discovery-")));
      client = new NdjsonProcessClient({
        provider: "gemini",
        command: binaryPath,
        args: appendAcpFlag(resolvedCommand.prefixArgs),
        cwd: probeCwd,
        env,
      });

      await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "gomsoon", version: "0.1.0" },
        },
        { signal, jsonrpc: "2.0" },
      );

      const sessionResponse = await client.request(
        "session/new",
        {
          cwd: probeCwd,
          mcpServers: [],
        },
        { signal, jsonrpc: "2.0" },
      );

      return {
        binaryPath,
        models: await discoverAcpModels(client, sessionResponse, signal),
      };
    } finally {
      cleanup();
      await client?.close();
      if (!options.cwd && probeCwd) {
        await rm(probeCwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec {
    const resolvedCommand = resolveProviderCommand("gemini", options.config);
    const env = createProviderEnv("gemini", options.config, {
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

    const protocolParams: Record<string, unknown> = {};
    if (model) {
      protocolParams["model"] = model;
    }
    if (modeId) {
      protocolParams["modeId"] = modeId;
    }
    if (reasoningEffort) {
      protocolParams["reasoningEffort"] = reasoningEffort;
    }
    // ACP session/new does not natively accept appendSystemPrompt,
    // so Gemini delivers composed system prompts by prepending to the first user prompt.
    if (composedSystemPrompt) {
      protocolParams["initialPromptPrefix"] = composedSystemPrompt;
    }
    if (options.profile?.options) {
      protocolParams["options"] = options.profile.options;
    }

    return {
      provider: "gemini",
      ...(options.account ? { accountId: options.account.accountId } : {}),
      command: resolvedCommand.binary,
      args: appendAcpFlag(resolvedCommand.prefixArgs),
      env,
      model,
      modeId,
      reasoningEffort,
      composedSystemPrompt,
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt",
      profileId: options.profile?.id,
      protocolParams,
    };
  }
}
