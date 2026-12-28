import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelDescriptorSchema, type PermissionMode } from "@gomsoon/protocol";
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

const DEFAULT_COPILOT_DISCOVERY_TIMEOUT_MS = 10_000;

export const COPILOT_PROVIDER_ID = "copilot";
export const COPILOT_DISPLAY_NAME = "GitHub Copilot";
export const COPILOT_AGENT_MODE_ID = "https://agentclientprotocol.com/protocol/session-modes#agent";
export const COPILOT_PLAN_MODE_ID = "https://agentclientprotocol.com/protocol/session-modes#plan";
export const COPILOT_ALLOW_ALL_CONFIG_ID = "allow_all";
export const COPILOT_ALLOW_ALL_ON = "on";
export const COPILOT_ALLOW_ALL_OFF = "off";

export const COPILOT_MISSING_MESSAGE =
  "GitHub Copilot CLI not found on the host. Install it from https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli and ensure 'copilot' is on PATH.";

export const COPILOT_SIGNED_OUT_MESSAGE =
  "GitHub Copilot CLI is installed, but not signed in on the host. Run 'copilot' or 'copilot login' in a terminal to sign in.";

export const COPILOT_START_FAILED_MESSAGE =
  "Could not start GitHub Copilot over ACP. Check that 'copilot --acp' works and that you are signed in on the host.";

const COPILOT_AUTH_ERROR_PATTERN =
  /not\s+authenticated|unauthenticated|authentication\s+required|please\s+authenticate|not\s+logged\s+in|no\s+authentication|copilot\s+(?:auth\s+)?login|please\s+sign\s+in|auth\s+required/i;

function appendCopilotAcpFlag(prefixArgs: string[]): string[] {
  return prefixArgs.includes("--acp") ? [...prefixArgs] : [...prefixArgs, "--acp"];
}

export function isCopilotAuthError(error: unknown, stderr?: string): boolean {
  if (error instanceof ProviderAdapterError && error.code === "auth_required") {
    return true;
  }
  const acpCode =
    isRecord(error) && typeof error["acpCode"] === "number" ? error["acpCode"] : undefined;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const errorStderr =
    error instanceof ProviderAdapterError && error.stderr ? error.stderr : (stderr ?? "");
  const combined = errorStderr ? `${message}\n${errorStderr}` : message;
  if (COPILOT_AUTH_ERROR_PATTERN.test(combined)) {
    return true;
  }
  return acpCode === -32000 && /\b(?:auth|authenticate|login|sign\s*in)\b/i.test(message);
}

export function resolveCopilotAcpModeId(
  mode: PermissionMode,
  offeredModes?: readonly unknown[],
): string {
  const preferred =
    mode === "plan"
      ? [COPILOT_PLAN_MODE_ID, "plan"]
      : [COPILOT_AGENT_MODE_ID, "agent", "ask"];
  if (offeredModes && offeredModes.length > 0) {
    for (const candidate of preferred) {
      if (offeredModes.some((entry) => isRecord(entry) && entry["id"] === candidate)) {
        return candidate;
      }
    }
  }
  return preferred[0]!;
}

export class CopilotProviderAdapter implements ProviderAdapter {
  readonly id = COPILOT_PROVIDER_ID;
  readonly displayName = COPILOT_DISPLAY_NAME;

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const resolvedCommand = resolveProviderCommand(COPILOT_PROVIDER_ID, options.config);
    const env = createProviderEnv(COPILOT_PROVIDER_ID, options.config, {
      baseEnv: options.baseEnv,
      overlays: [{ NO_BROWSER: "true" }],
    });
    const binaryPath = await resolveExecutablePath(resolvedCommand.binary, env);
    if (!binaryPath) {
      throw new ProviderAdapterError({
        code: "binary_not_found",
        provider: COPILOT_PROVIDER_ID,
        message: COPILOT_MISSING_MESSAGE,
      });
    }

    const timeoutMs =
      options.timeoutMs ??
      options.config.catalogRefreshTimeoutMs ??
      DEFAULT_COPILOT_DISCOVERY_TIMEOUT_MS;
    const { signal, cleanup } = createTimeoutSignal(timeoutMs, options.signal);

    let probeCwd: string | undefined;
    let client: NdjsonProcessClient | undefined;

    try {
      probeCwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "gomsoon-copilot-discovery-")));
      client = new NdjsonProcessClient({
        provider: COPILOT_PROVIDER_ID,
        command: binaryPath,
        args: appendCopilotAcpFlag(resolvedCommand.prefixArgs),
        cwd: probeCwd,
        env,
      });

      const init = await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "gomsoon", version: "0.1.0" },
        },
        { signal, jsonrpc: "2.0" },
      );

      if (isRecord(init) && typeof init["protocolVersion"] === "number" && init["protocolVersion"] !== 1) {
        throw new ProviderAdapterError({
          code: "protocol_error",
          provider: COPILOT_PROVIDER_ID,
          message: `GitHub Copilot uses ACP protocol version ${init["protocolVersion"]}, which is not supported.`,
        });
      }

      const sessionResponse = await client.request(
        "session/new",
        {
          cwd: probeCwd,
          mcpServers: [],
        },
        { signal, jsonrpc: "2.0" },
      );

      const caps = isRecord(init) && isRecord(init["agentCapabilities"]) ? init["agentCapabilities"] : {};
      const attachmentSupport = acpAcceptsDirectories(caps)
        ? ("files" as const)
        : isRecord(caps["promptCapabilities"]) && caps["promptCapabilities"]["image"] === true
          ? ("images" as const)
          : ("none" as const);

      const models = parseGeminiAcpCatalog(sessionResponse).map(({ id, label, description, isDefault }) =>
        ModelDescriptorSchema.parse({
          id,
          label,
          description,
          isDefault,
          provider: COPILOT_PROVIDER_ID,
          supportsReasoningEffort: false,
          reasoningLevels: [],
        }),
      );

      return {
        binaryPath,
        attachmentSupport,
        models,
      };
    } catch (error) {
      if (signal.aborted) {
        throw new ProviderAdapterError({
          code: "timeout",
          provider: COPILOT_PROVIDER_ID,
          message: "Timed out while starting GitHub Copilot over ACP. Check your host CLI and sign-in.",
          cause: error,
        });
      }
      if (isCopilotAuthError(error)) {
        const adapterError = error instanceof ProviderAdapterError ? error : undefined;
        throw new ProviderAdapterError({
          code: "auth_required",
          provider: COPILOT_PROVIDER_ID,
          message: COPILOT_SIGNED_OUT_MESSAGE,
          exitCode: adapterError?.exitCode,
          stderr: adapterError?.stderr,
          cause: error,
        });
      }
      const adapterError = error instanceof ProviderAdapterError ? error : undefined;
      throw new ProviderAdapterError({
        code: "protocol_error",
        provider: COPILOT_PROVIDER_ID,
        message: COPILOT_START_FAILED_MESSAGE,
        exitCode: adapterError?.exitCode,
        stderr: adapterError?.stderr,
        cause: error,
      });
    } finally {
      cleanup();
      await client?.close();
      if (!options.cwd && probeCwd) {
        await rm(probeCwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec {
    const resolvedCommand = resolveProviderCommand(COPILOT_PROVIDER_ID, options.config);
    const env = createProviderEnv(COPILOT_PROVIDER_ID, options.config, {
      baseEnv: options.baseEnv,
    });
    const model = options.model ?? options.profile?.model;
    const modeId = options.modeId ?? options.profile?.modeId ?? "ask";
    const reasoningEffort = options.reasoningEffort ?? options.profile?.reasoningEffort;
    const composedSystemPrompt = composeAgentSystemPrompt({
      systemPrompt: options.systemPrompt ?? options.profile?.systemPrompt,
      profileAppendSystemPrompt: options.profile?.appendSystemPrompt,
      daemonAppendSystemPrompt: options.config.appendSystemPrompt,
      extraAppendSystemPrompt: options.appendSystemPrompt,
    });

    return {
      provider: COPILOT_PROVIDER_ID,
      command: resolvedCommand.binary,
      args: appendCopilotAcpFlag(resolvedCommand.prefixArgs),
      env,
      model,
      modeId,
      reasoningEffort,
      composedSystemPrompt,
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt",
      profileId: options.profile?.id,
    };
  }
}

export const copilotAdapter: ProviderAdapter = new CopilotProviderAdapter();

export function withCopilot(
  entries: readonly { source: string; adapter: ProviderAdapter }[] = [],
): readonly { source: string; adapter: ProviderAdapter }[] {
  return entries.some((entry) => entry.adapter.id === COPILOT_PROVIDER_ID)
    ? entries
    : [...entries, { source: "gomsoon:copilot", adapter: copilotAdapter }];
}
