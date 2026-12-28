import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { ModelDescriptorSchema, type PermissionMode } from "@gomsoon/protocol";
import { acpAcceptsDirectories } from "../attachments/prompt.js";
import type { CustomAgents } from "./custom.js";
import { ProviderAdapterError } from "./errors.js";
import { parseGeminiAcpCatalog } from "./gemini.js";
import {
  composeAgentSystemPrompt,
  createProviderEnv,
  isRecord,
  resolveExecutablePath,
  resolveProviderCommand,
} from "./launch-config.js";
import { claimedByAnotherSource, withLocalBin } from "./mistral-vibe.js";
import { createTimeoutSignal, NdjsonProcessClient } from "./ndjson-rpc.js";
import type {
  BuildProviderLaunchOptions,
  ProviderAdapter,
  ProviderDiscoveryOptions,
  ProviderDiscoveryResult,
  ProviderLaunchSpec,
} from "./types.js";

const execute = promisify(execFile);

export const FX_ID = "fx";
export const FX_SOURCE = "gomsoon:fx";
export const FX_AUTH_REQUIRED = -32000;

/** Another fx process, such as one in a terminal, has the session open. */
export const isFxSessionBusy = (error: unknown) => error instanceof Error && /session is busy/i.test(error.message);

const DEFAULT_TIMEOUT_MS = 10_000;
/** Shorter than a discovery, so one `fx` that never answers does not hide the next. */
const PROBE_TIMEOUT_MS = 5_000;
const INSTALL_HINT = "Install it on the host from https://fx.sh/docs/getting-started/installation.";

/** The names fx has for the access modes it supports. */
const FX_MODES = {
  ask: "ask",
  review: "auto",
  auto: "full-access",
} satisfies Partial<Record<PermissionMode, string>>;

const isFxMode = (mode: string): mode is keyof typeof FX_MODES => Object.hasOwn(FX_MODES, mode);

function command(config: ProviderDiscoveryOptions["config"], baseEnv?: NodeJS.ProcessEnv) {
  const { binary, prefixArgs } = resolveProviderCommand(FX_ID, config);
  return {
    binary,
    args: prefixArgs.includes("acp") ? prefixArgs : [...prefixArgs, "acp"],
    // The fx installer uses ~/.local/bin, which a daemon started from the desktop may not have.
    env: withLocalBin(createProviderEnv(FX_ID, config, { baseEnv, overlays: [{ NO_BROWSER: "true" }] })),
  };
}

/**
 * The first `fx` that is the coding agent. An unrelated JSON viewer has the same name, so every
 * match on PATH is asked for the help of its `acp` command before it is used.
 */
export async function findFxAgent(
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<string> {
  const help = [...args.slice(0, args.indexOf("acp") + 1), "--help"];
  const folders = /[\\/]/.test(binary) ? [""] : (env["PATH"] ?? "").split(delimiter).filter(isAbsolute);
  let other: string | undefined;
  let silent: { file: string; cause: unknown } | undefined;
  for (const folder of new Set(folders)) {
    const file = await resolveExecutablePath(binary, { ...env, PATH: folder });
    if (!file) continue;
    try {
      const probe = execute(file, help, {
        cwd: tmpdir(), env, signal, timeout: PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024,
      });
      // A JSON viewer may wait for its input.
      probe.child.stdin?.on("error", () => undefined).end();
      const { stdout } = await probe;
      if (/\bfx acp\b/.test(stdout)) return file;
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as { killed?: boolean }).killed) silent ??= { file, cause: error };
    }
    other ??= file;
  }
  if (silent) {
    throw new ProviderAdapterError({
      code: "timeout", provider: FX_ID, message: `${silent.file} did not answer in time. Try again.`, cause: silent.cause,
    });
  }
  throw new ProviderAdapterError({
    code: "binary_not_found",
    provider: FX_ID,
    message: other
      ? `${other} is not the fx coding agent, or is too old to have 'fx acp'. ${INSTALL_HINT}`
      : `The fx coding agent was not found on PATH or in ~/.local/bin. ${INSTALL_HINT}`,
  });
}

export const fxAdapter: ProviderAdapter = {
  id: FX_ID,
  displayName: "fx",

  async isInstalled({ config, baseEnv }) {
    const { binary, args, env } = command(config, baseEnv);
    return findFxAgent(binary, args, env).then(() => true, () => false);
  },

  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec {
    const mode = options.modeId ?? options.profile?.modeId ?? "ask";
    if (!isFxMode(mode)) throw new Error(`fx does not support '${mode}' mode.`);
    const { binary, args, env } = command(options.config, options.baseEnv);
    return {
      provider: FX_ID,
      command: binary,
      // ACP's own mode change would also rewrite permission_mode in the user's ~/.fx/settings.json.
      args: [...args, "--permission-mode", FX_MODES[mode]],
      env,
      model: options.model ?? options.profile?.model,
      modeId: FX_MODES[mode],
      composedSystemPrompt: composeAgentSystemPrompt({
        systemPrompt: options.systemPrompt ?? options.profile?.systemPrompt,
        profileAppendSystemPrompt: options.profile?.appendSystemPrompt,
        daemonAppendSystemPrompt: options.config.appendSystemPrompt,
        extraAppendSystemPrompt: options.appendSystemPrompt,
      }),
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt",
      profileId: options.profile?.id,
    };
  },

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const { binary, args, env } = command(options.config, options.baseEnv);
    const { signal, cleanup } = createTimeoutSignal(
      options.timeoutMs ?? options.config.catalogRefreshTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.signal,
    );
    let probeCwd: string | undefined;
    let client: NdjsonProcessClient | undefined;
    try {
      const binaryPath = await findFxAgent(binary, args, env, signal);
      probeCwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "gomsoon-fx-discovery-")));
      client = new NdjsonProcessClient({
        provider: FX_ID,
        command: binaryPath,
        args: [...args, "--permission-mode", "ask"],
        cwd: probeCwd,
        env,
      });
      const rpc = { signal, jsonrpc: "2.0" as const };
      const init = await client.request(
        "initialize",
        { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "gomsoon", version: "0.1.0" } },
        rpc,
      );
      if (!isRecord(init) || init["protocolVersion"] !== 1) {
        throw new ProviderAdapterError({
          code: "protocol_error",
          provider: FX_ID,
          message: `fx uses ACP protocol version ${isRecord(init) ? init["protocolVersion"] : "unknown"}, which is not supported.`,
        });
      }
      const session = await client.request("session/new", { cwd: probeCwd, mcpServers: [] }, rpc);
      const caps = isRecord(init["agentCapabilities"]) ? init["agentCapabilities"] : {};
      const prompt = isRecord(caps["promptCapabilities"]) ? caps["promptCapabilities"] : {};
      return {
        binaryPath,
        attachmentSupport: acpAcceptsDirectories(caps) ? "files" : prompt["image"] === true ? "images" : "none",
        // fx lists effort levels for the current model only, and a turn does not set them.
        models: parseGeminiAcpCatalog(session).map(({ id, label, description, isDefault }) =>
          ModelDescriptorSchema.parse({
            id, label, description, isDefault, provider: FX_ID, supportsReasoningEffort: false, reasoningLevels: [],
          }),
        ),
      };
    } catch (error) {
      const known = error instanceof ProviderAdapterError ? error : undefined;
      if (signal.aborted) {
        throw new ProviderAdapterError({
          code: "timeout", provider: FX_ID, message: "fx did not start in time on the host.", cause: error,
        });
      }
      if (known?.rpcCode === FX_AUTH_REQUIRED) {
        throw new ProviderAdapterError({
          code: "auth_required", provider: FX_ID, message: `fx is not signed in on the host. ${known.message}`, cause: error,
        });
      }
      if (known?.code === "process_exit" || known?.code === "spawn_error") {
        throw new ProviderAdapterError({
          code: "protocol_error",
          provider: FX_ID,
          message: `Could not start 'fx acp' on the host. ${known.stderr?.trim() || known.message}`,
          exitCode: known.exitCode,
          stderr: known.stderr,
          cause: error,
        });
      }
      throw error;
    } finally {
      cleanup();
      await client?.close();
      if (!options.cwd && probeCwd) await rm(probeCwd, { recursive: true, force: true }).catch(() => {});
    }
  },
};

/** Adds fx unless a plugin has the ID or the user already added fx as an agent of their own. */
export function withFx(
  entries: readonly { source: string; adapter: ProviderAdapter }[],
  identityDirectory: string,
  customAgents: CustomAgents,
): readonly { source: string; adapter: ProviderAdapter }[] {
  return entries.some((entry) => entry.adapter.id === FX_ID) ||
    claimedByAnotherSource(identityDirectory, FX_ID, FX_SOURCE) ||
    customAgents.hasCatalogAgent(FX_ID)
    ? entries
    : [...entries, { source: FX_SOURCE, adapter: fxAdapter }];
}
