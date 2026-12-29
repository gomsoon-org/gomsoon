import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelDescriptorSchema, SpeedSchema, type ModelDescriptor } from "@gomsoon/protocol";
import { ProviderAdapterError } from "./errors.js";
import {
  composeAgentSystemPrompt,
  composeSystemPromptParts,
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

const DEFAULT_CODEX_DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_MODEL_PAGES = 100;

interface CodexReasoningEffortEntry {
  reasoningEffort?: string;
  description?: string;
}

interface RawCodexModel {
  id: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  hidden?: boolean;
  model?: string;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: CodexReasoningEffortEntry[];
  [key: string]: unknown;
}

export interface CodexConfiguredDefaults {
  configuredDefaultModelId?: string;
  configuredDefaultReasoningEffort?: string;
}

function parseRawCodexModel(item: unknown, index: number): RawCodexModel {
  if (!isRecord(item) || typeof item["id"] !== "string" || item["id"].trim().length === 0) {
    throw new ProviderAdapterError({
      code: "catalog_parse_error",
      provider: "codex",
      message: `Invalid Codex model entry at index ${index}: missing non-empty 'id'`,
    });
  }
  const rawEfforts = item["supportedReasoningEfforts"];
  let supportedReasoningEfforts: CodexReasoningEffortEntry[] | undefined;
  if (rawEfforts !== undefined) {
    if (!Array.isArray(rawEfforts)) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "codex",
        message: `Invalid Codex model entry '${item["id"]}': 'supportedReasoningEfforts' must be an array`,
      });
    }
    supportedReasoningEfforts = rawEfforts.map((entry) => {
      if (!isRecord(entry)) {
        throw new ProviderAdapterError({
          code: "catalog_parse_error",
          provider: "codex",
          message: `Invalid Codex reasoning effort entry for '${item["id"]}'`,
        });
      }
      return {
        reasoningEffort:
          typeof entry["reasoningEffort"] === "string" ? entry["reasoningEffort"] : undefined,
        description: typeof entry["description"] === "string" ? entry["description"] : undefined,
      };
    });
  }

  return {
    ...item,
    id: item["id"],
    displayName: typeof item["displayName"] === "string" ? item["displayName"] : undefined,
    description: typeof item["description"] === "string" ? item["description"] : undefined,
    isDefault: typeof item["isDefault"] === "boolean" ? item["isDefault"] : undefined,
    hidden: typeof item["hidden"] === "boolean" ? item["hidden"] : undefined,
    model: typeof item["model"] === "string" ? item["model"] : undefined,
    defaultReasoningEffort:
      typeof item["defaultReasoningEffort"] === "string"
        ? item["defaultReasoningEffort"]
        : undefined,
    supportedReasoningEfforts,
  };
}

export async function readCodexModelPages(
  request: (params: Record<string, unknown>) => Promise<unknown>,
): Promise<{ data: RawCodexModel[] }> {
  const models = new Map<string, RawCodexModel>();
  const cursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    const rawPage = await request(cursor ? { cursor } : {});
    if (!isRecord(rawPage)) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "codex",
        message: "Invalid Codex model/list page: expected object",
      });
    }

    const rawData = rawPage["data"];
    if (rawData !== undefined && !Array.isArray(rawData)) {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "codex",
        message: "Invalid Codex model/list page: 'data' must be an array",
      });
    }

    for (let i = 0; i < (rawData ?? []).length; i += 1) {
      const model = parseRawCodexModel(rawData![i], i);
      models.set(model.id, model);
    }

    const rawCursor = rawPage["nextCursor"];
    if (rawCursor !== undefined && rawCursor !== null && typeof rawCursor !== "string") {
      throw new ProviderAdapterError({
        code: "catalog_parse_error",
        provider: "codex",
        message: "Invalid Codex model/list page: 'nextCursor' must be string or null",
      });
    }

    const nextCursor = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : null;
    if (!nextCursor) {
      return { data: [...models.values()] };
    }
    if (cursors.has(nextCursor)) {
      throw new ProviderAdapterError({
        code: "protocol_error",
        provider: "codex",
        message: "Codex model/list repeated a pagination cursor",
      });
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }

  throw new ProviderAdapterError({
    code: "protocol_error",
    provider: "codex",
    message: `Codex model/list exceeded ${MAX_MODEL_PAGES} pages`,
  });
}

export function parseCodexModelCatalog(
  rawResponse: unknown,
  defaults: CodexConfiguredDefaults = {},
): ModelDescriptor[] {
  if (!isRecord(rawResponse) || !Array.isArray(rawResponse["data"])) {
    throw new ProviderAdapterError({
      code: "catalog_parse_error",
      provider: "codex",
      message: "Invalid Codex model catalog payload: expected object with 'data' array",
    });
  }

  const parsedModels = rawResponse["data"].map((item, idx) => parseRawCodexModel(item, idx));
  const visibleModels = parsedModels.filter((entry) => entry.hidden !== true);
  const hasConfiguredDefaultModel =
    typeof defaults.configuredDefaultModelId === "string" &&
    visibleModels.some((entry) => entry.id === defaults.configuredDefaultModelId);

  const configuredId = defaults.configuredDefaultModelId?.trim();
  // Codex starts with the configured model even when its list leaves it out.
  const unlisted =
    configuredId && !hasConfiguredDefaultModel
      ? [
          ModelDescriptorSchema.parse({
            id: configuredId,
            label: configuredId,
            provider: "codex",
            isDefault: true,
          }),
        ]
      : [];

  const listed = visibleModels.map((entry) => {
    const levels: string[] = [];
    const seenLevels = new Set<string>();
    for (const effortEntry of entry.supportedReasoningEfforts ?? []) {
      const level = effortEntry.reasoningEffort?.trim();
      if (level && !seenLevels.has(level)) {
        seenLevels.add(level);
        levels.push(level);
      }
    }

    const configuredEffort = defaults.configuredDefaultReasoningEffort?.trim();
    const modelDefaultEffort = entry.defaultReasoningEffort?.trim();
    const defaultReasoningLevel =
      (configuredEffort && seenLevels.has(configuredEffort) ? configuredEffort : undefined) ??
      (modelDefaultEffort && (seenLevels.size === 0 || seenLevels.has(modelDefaultEffort))
        ? modelDefaultEffort
        : undefined) ??
      levels[0];

    const isDefault = hasConfiguredDefaultModel
      ? entry.id === defaults.configuredDefaultModelId
      : unlisted.length === 0 && entry.isDefault === true;

    const speeds = new Map<string, { id: string; label: string }>();
    if (Array.isArray(entry.serviceTiers)) {
      for (const tier of entry.serviceTiers) {
        if (!isRecord(tier) || tier.id === "default") continue;
        const parsed = SpeedSchema.safeParse({ id: tier.id, label: tier.name });
        if (parsed.success) speeds.set(parsed.data.id, parsed.data);
      }
    }
    return ModelDescriptorSchema.parse({
      ...(speeds.size ? { speeds: [...speeds.values()] } : {}),
      id: entry.id,
      label: entry.displayName?.trim() || entry.id,
      provider: "codex",
      description: entry.description,
      isDefault,
      supportsReasoningEffort: levels.length > 0,
      reasoningLevels: levels,
      defaultReasoningLevel,
    });
  });
  return [...unlisted, ...listed];
}

function appendAppServerArg(prefixArgs: string[]): string[] {
  return prefixArgs.includes("app-server") ? [...prefixArgs] : [...prefixArgs, "app-server"];
}

export class CodexProviderAdapter implements ProviderAdapter {
  readonly id = "codex" as const;

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const resolvedCommand = resolveProviderCommand("codex", options.config);
    const env = createProviderEnv("codex", options.config, {
      baseEnv: options.baseEnv,
      account: options.account,
    });
    const binaryPath = await resolveExecutablePath(resolvedCommand.binary, env);
    if (!binaryPath) {
      throw new ProviderAdapterError({
        code: "binary_not_found",
        provider: "codex",
        message: `Executable '${resolvedCommand.binary}' not found`,
      });
    }

    const timeoutMs =
      options.timeoutMs ??
      options.config.catalogRefreshTimeoutMs ??
      DEFAULT_CODEX_DISCOVERY_TIMEOUT_MS;
    const { signal, cleanup } = createTimeoutSignal(timeoutMs, options.signal);

    let probeCwd: string | undefined;
    let client: NdjsonProcessClient | undefined;

    try {
      probeCwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "gomsoon-codex-discovery-")));
      client = new NdjsonProcessClient({
        provider: "codex",
        command: binaryPath,
        args: appendAppServerArg(resolvedCommand.prefixArgs),
        cwd: probeCwd,
        env,
      });

      await client.request(
        "initialize",
        {
          clientInfo: { name: "gomsoon", version: "0.1.0" },
          capabilities: {},
        },
        { signal },
      );
      client.notify("initialized", {});

      const rawPages = await readCodexModelPages((params) =>
        client!.request("model/list", params, { signal }),
      );

      let configuredDefaults: CodexConfiguredDefaults = {};
      try {
        const configRes = await client.request("config/read", { cwd: probeCwd }, { signal });
        const configObj = isRecord(configRes) && isRecord(configRes["config"])
          ? configRes["config"]
          : undefined;
        configuredDefaults = {
          configuredDefaultModelId:
            typeof configObj?.["model"] === "string" ? configObj["model"] : undefined,
          configuredDefaultReasoningEffort:
            typeof configObj?.["model_reasoning_effort"] === "string"
              ? configObj["model_reasoning_effort"]
              : undefined,
        };
      } catch {
        // config/read is optional for model discovery.
      }

      return {
        binaryPath,
        models: parseCodexModelCatalog(rawPages, configuredDefaults),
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
    const resolvedCommand = resolveProviderCommand("codex", options.config);
    const env = createProviderEnv("codex", options.config, {
      baseEnv: options.baseEnv,
      account: options.account,
    });
    const model = options.model ?? options.profile?.model;
    const modeId = options.modeId ?? options.profile?.modeId;
    const reasoningEffort = options.reasoningEffort ?? options.profile?.reasoningEffort;

    const gomsoonPrompt = composeAgentSystemPrompt({
      systemPrompt: options.systemPrompt ?? options.profile?.systemPrompt,
      profileAppendSystemPrompt: options.profile?.appendSystemPrompt,
      daemonAppendSystemPrompt: options.config.appendSystemPrompt,
      extraAppendSystemPrompt: options.appendSystemPrompt,
    });
    // Codex thread developerInstructions replaces config developer_instructions,
    // so preserve configured developer_instructions ahead of Gomsoon's prompt when appending.
    const developerInstructions = gomsoonPrompt
      ? composeSystemPromptParts(options.configuredDeveloperInstructions, gomsoonPrompt)
      : undefined;

    const protocolParams: Record<string, unknown> = {};
    if (model) {
      protocolParams["model"] = model;
    }
    if (reasoningEffort) {
      protocolParams["effort"] = reasoningEffort;
    }
    if (modeId) {
      protocolParams["modeId"] = modeId;
    }
    if (developerInstructions) {
      protocolParams["developerInstructions"] = developerInstructions;
    }
    if (options.profile?.options) {
      protocolParams["options"] = options.profile.options;
    }

    return {
      provider: "codex",
      ...(options.account ? { accountId: options.account.accountId } : {}),
      command: resolvedCommand.binary,
      args: appendAppServerArg(resolvedCommand.prefixArgs),
      env,
      model,
      modeId,
      reasoningEffort,
      composedSystemPrompt: gomsoonPrompt,
      supportsAppendSystemPrompt: true,
      systemPromptDelivery: "developer_instructions",
      profileId: options.profile?.id,
      protocolParams,
    };
  }
}
