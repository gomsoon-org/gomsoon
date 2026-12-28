import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ModelDescriptorSchema } from "@gomsoon/protocol";
import { acpAcceptsDirectories } from "../attachments/prompt.js";
import { ProviderAdapterError } from "./errors.js";
import { parseGeminiAcpCatalog } from "./gemini.js";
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

export const MISTRAL_VIBE_ID = "mistral-vibe" as const;
export const MISTRAL_VIBE_NAME = "Mistral Vibe";
export const MISTRAL_VIBE_SOURCE = "gomsoon:mistral-vibe";

const DEFAULT_VIBE_DISCOVERY_TIMEOUT_MS = 10_000;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const VIBE_UNCONFIGURED_ERROR_CODE = -32000;

export const MISTRAL_VIBE_INSTALL_HINT =
  "Install Mistral Vibe on the host (vibe-acp was not found on PATH or in ~/.local/bin). " +
  "Install with `curl -LsSf https://mistral.ai/vibe/install.sh | bash`, `uv tool install mistral-vibe`, or `brew install mistral-vibe`.";

function vibeConfigPath(env?: NodeJS.ProcessEnv): string {
  const vibeHome = env?.["VIBE_HOME"]?.trim();
  return vibeHome ? join(vibeHome, "config.toml") : "~/.vibe/config.toml";
}

function configHint(env?: NodeJS.ProcessEnv): string {
  return `Mistral Vibe is not configured on the host. Run \`vibe --setup\` in a terminal, or configure MISTRAL_API_KEY or ${vibeConfigPath(env)}.`;
}

function configErrorMessage(detail: string, env?: NodeJS.ProcessEnv): string {
  return `Mistral Vibe config error: ${detail}. Check ${vibeConfigPath(env)} or run \`vibe --setup\`.`;
}

export function mapMistralVibeError(
  code: number | undefined,
  message: string,
  env?: NodeJS.ProcessEnv,
): string {
  return code === VIBE_UNCONFIGURED_ERROR_CODE ? configHint(env) : message;
}

/**
 * uv and the official Mistral Vibe installer place `vibe-acp` in `~/.local/bin`, which GUI-launched
 * daemons often omit from PATH. Append it at the end so explicit PATH entries still take priority.
 */
export function withLocalBin(env: Record<string, string>): Record<string, string> {
  const home = env["HOME"] || env["USERPROFILE"];
  if (!home) return env;
  const localBin = join(home, ".local", "bin");
  const current = env["PATH"] ?? "";
  const entries = current.split(delimiter).filter((entry) => entry.length > 0);
  if (entries.includes(localBin)) return env;
  return {
    ...env,
    PATH: entries.length > 0 ? `${current}${delimiter}${localBin}` : localBin,
  };
}

/** Whether owners.json gives the ID to another source, whose chats must not be taken over. */
export function claimedByAnotherSource(
  identityDirectory: string | undefined,
  id: string,
  source: string,
): boolean {
  if (!identityDirectory) return false;
  try {
    const raw = JSON.parse(readFileSync(join(identityDirectory, "owners.json"), "utf8"));
    if (!isRecord(raw) || typeof raw[id] !== "string") return false;
    const ownFingerprint = createHash("sha256").update(source).digest("hex");
    return raw[id] !== ownFingerprint;
  } catch {
    return false;
  }
}

export const mistralVibeAdapter: ProviderAdapter = {
  id: MISTRAL_VIBE_ID,
  displayName: MISTRAL_VIBE_NAME,

  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec {
    const mode = options.modeId ?? options.profile?.modeId ?? "ask";
    if (mode !== "ask") {
      throw new Error("Mistral Vibe only supports Ask mode.");
    }
    // Resolve vibe-acp independently from the interactive `vibe` command.
    const resolved = resolveProviderCommand(MISTRAL_VIBE_ID, options.config);
    const env = withLocalBin(
      createProviderEnv(MISTRAL_VIBE_ID, options.config, {
        baseEnv: options.baseEnv,
      }),
    );
    const model = options.model ?? options.profile?.model;
    const composedSystemPrompt = composeAgentSystemPrompt({
      systemPrompt: options.systemPrompt ?? options.profile?.systemPrompt,
      profileAppendSystemPrompt: options.profile?.appendSystemPrompt,
      daemonAppendSystemPrompt: options.config.appendSystemPrompt,
      extraAppendSystemPrompt: options.appendSystemPrompt,
    });

    return {
      provider: MISTRAL_VIBE_ID,
      command: resolved.binary,
      args: [...resolved.prefixArgs],
      env,
      model,
      modeId: "ask",
      composedSystemPrompt,
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt",
      profileId: options.profile?.id,
    };
  },

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const resolved = resolveProviderCommand(MISTRAL_VIBE_ID, options.config);
    const env = withLocalBin(
      createProviderEnv(MISTRAL_VIBE_ID, options.config, {
        baseEnv: options.baseEnv,
        overlays: [{ NO_BROWSER: "true" }],
      }),
    );
    const binaryPath = await resolveExecutablePath(resolved.binary, env);
    if (!binaryPath) {
      throw new ProviderAdapterError({
        provider: MISTRAL_VIBE_ID,
        code: "binary_not_found",
        message: MISTRAL_VIBE_INSTALL_HINT,
      });
    }

    const timeoutMs =
      options.timeoutMs ??
      options.config.catalogRefreshTimeoutMs ??
      DEFAULT_VIBE_DISCOVERY_TIMEOUT_MS;
    const { signal, cleanup } = createTimeoutSignal(timeoutMs, options.signal);

    let probeCwd: string | undefined;
    let client: NdjsonProcessClient | undefined;
    try {
      signal.throwIfAborted();
      probeCwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "gomsoon-vibe-discovery-")));
      client = new NdjsonProcessClient({
        provider: MISTRAL_VIBE_ID,
        command: binaryPath,
        args: [...resolved.prefixArgs],
        cwd: probeCwd,
        env,
      });

      const rpc = { signal, jsonrpc: "2.0" as const };
      const init = await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "gomsoon", version: "0.1.0" },
        },
        rpc,
      );
      if (!isRecord(init) || (init["protocolVersion"] !== undefined && init["protocolVersion"] !== 1)) {
        throw new ProviderAdapterError({
          provider: MISTRAL_VIBE_ID,
          code: "protocol_error",
          message: "Mistral Vibe returned an unsupported ACP protocol version.",
        });
      }

      // Probe host configuration via vibe-acp's _auth/status when supported.
      try {
        const auth = await client.request("_auth/status", {}, rpc);
        if (isRecord(auth)) {
          if (typeof auth["configError"] === "string" && auth["configError"].trim().length > 0) {
            throw new ProviderAdapterError({
              provider: MISTRAL_VIBE_ID,
              code: "protocol_error",
              message: configErrorMessage(auth["configError"].trim(), env),
            });
          }
          if (auth["authenticated"] === false) {
            throw new ProviderAdapterError({
              provider: MISTRAL_VIBE_ID,
              code: "protocol_error",
              message: configHint(env),
            });
          }
        }
      } catch (error) {
        if (!(error instanceof ProviderAdapterError && error.rpcCode === JSON_RPC_METHOD_NOT_FOUND)) {
          throw error;
        }
      }

      let sessionResponse: unknown;
      try {
        sessionResponse = await client.request(
          "session/new",
          { cwd: probeCwd, mcpServers: [] },
          rpc,
        );
      } catch (error) {
        if (error instanceof ProviderAdapterError && error.rpcCode === VIBE_UNCONFIGURED_ERROR_CODE) {
          throw new ProviderAdapterError({
            provider: MISTRAL_VIBE_ID,
            code: "protocol_error",
            message: configHint(env),
            cause: error,
          });
        }
        throw error;
      }

      if (!isRecord(sessionResponse) || typeof sessionResponse["sessionId"] !== "string") {
        throw new ProviderAdapterError({
          provider: MISTRAL_VIBE_ID,
          code: "protocol_error",
          message: "Mistral Vibe did not return a valid ACP session.",
        });
      }

      const caps = isRecord(init["agentCapabilities"]) ? init["agentCapabilities"] : {};
      const attachmentSupport = acpAcceptsDirectories(caps)
        ? ("files" as const)
        : isRecord(caps["promptCapabilities"]) && caps["promptCapabilities"]["image"] === true
          ? ("images" as const)
          : ("none" as const);

      // Expose only supported model fields; ACP turns do not wire per-turn reasoning effort yet.
      const models = parseGeminiAcpCatalog(sessionResponse).map((model) =>
        ModelDescriptorSchema.parse({
          id: model.id,
          label: model.label,
          provider: MISTRAL_VIBE_ID,
          description: model.description,
          isDefault: model.isDefault,
          supportsReasoningEffort: false,
          reasoningLevels: [],
        }),
      );

      return { binaryPath, models, attachmentSupport };
    } finally {
      cleanup();
      await client?.close();
      if (!options.cwd && probeCwd) {
        await rm(probeCwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  },
};

export function withMistralVibe(
  entries: readonly { source: string; adapter: ProviderAdapter }[] = [],
  identityDirectory?: string,
) {
  if (
    entries.some((entry) => entry.adapter.id === MISTRAL_VIBE_ID) ||
    claimedByAnotherSource(identityDirectory, MISTRAL_VIBE_ID, MISTRAL_VIBE_SOURCE)
  ) {
    return entries;
  }
  return [...entries, { source: MISTRAL_VIBE_SOURCE, adapter: mistralVibeAdapter }];
}
