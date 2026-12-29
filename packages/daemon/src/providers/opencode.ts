import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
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
  withPathFallbacks,
} from "./launch-config.js";
import { claimedByAnotherSource } from "./mistral-vibe.js";
import { createTimeoutSignal, NdjsonProcessClient } from "./ndjson-rpc.js";
import { policyConfigContent, policyMarker } from "./opencode-policy.js";
import type {
  BuildProviderLaunchOptions,
  ProviderAdapter,
  ProviderDiscoveryOptions,
  ProviderDiscoveryResult,
  ProviderLaunchSpec,
} from "./types.js";

export const OPENCODE_ID = "opencode";
export const OPENCODE_NAME = "OpenCode";
export const OPENCODE_SOURCE = "gomsoon:opencode";

/**
 * Before its first launch with a plugin, OpenCode 1 installs an npm package into the user's configuration folder.
 * That took one to two and a half minutes when measured, and stopping it early makes the next launch start over.
 */
export const OPENCODE_START_TIMEOUT_MS = 300_000;

const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
const DELETE_SESSION_TIMEOUT_MS = 5_000;
const ACP_AUTH_REQUIRED = -32000;

export const OPENCODE_MISSING_MESSAGE =
  "OpenCode was not found on PATH or in ~/.opencode/bin on the host. Install it from https://opencode.ai/docs or with 'brew install opencode'.";
export const OPENCODE_SIGNED_OUT_MESSAGE =
  "OpenCode has no usable model provider on the host. Run 'opencode auth login' in a terminal, then try again.";
export const OPENCODE_START_TIMEOUT_MESSAGE =
  "OpenCode did not start in time. On its first run it installs a package into ~/.config/opencode, which needs a network connection. Check that 'opencode' starts in a terminal on the host, then try again.";
const OPENCODE_START_FAILED_MESSAGE =
  "Could not start OpenCode over ACP. Check that 'opencode acp' works in a terminal on the host.";

/** The official installer uses `~/.opencode/bin`, which daemons started from the desktop often lack in PATH. */
export function withOpenCodeBin(env: Record<string, string>): Record<string, string> {
  const home = env["HOME"] || env["USERPROFILE"];
  return home ? withPathFallbacks(env, [join(home, ".opencode", "bin"), join(home, ".local", "bin")]) : env;
}

const acpArgs = (prefix: readonly string[]) => (prefix.includes("acp") ? [...prefix] : [...prefix, "acp"]);

export function mapOpenCodeError(code: number | undefined, message: string): string {
  if (code === ACP_AUTH_REQUIRED) return OPENCODE_SIGNED_OUT_MESSAGE;
  const detail = message.replace(/^(?:Internal error|Invalid params): (?=\S)/, "");
  return /^No models are available$/i.test(detail) ? OPENCODE_SIGNED_OUT_MESSAGE : detail;
}

export function isOpenCodeSignedOut(error: unknown): boolean {
  return error instanceof Error && error.message === OPENCODE_SIGNED_OUT_MESSAGE;
}

const modeOption = (response: unknown) => {
  const options = isRecord(response) && Array.isArray(response["configOptions"]) ? response["configOptions"] : [];
  return options.find((o): o is Record<string, unknown> => isRecord(o) && o["id"] === "mode");
};

/** The agent OpenCode reports the session runs on. */
export function openCodeAgent(response: unknown): string | undefined {
  const current = modeOption(response)?.["currentValue"];
  return typeof current === "string" ? current : undefined;
}

/**
 * The agent to run this access mode with, or undefined when OpenCode does not show that the policy is in force.
 * Outside Plan it keeps the session's own agent, and otherwise takes the first, which is the user's default.
 */
export function openCodeAgentFor(
  mode: PermissionMode,
  response: unknown,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const options = modeOption(response)?.["options"];
  const agents = (Array.isArray(options) ? options : []).flatMap((o) =>
    isRecord(o) && typeof o["value"] === "string" ? [o["value"]] : [],
  );
  const marker = policyMarker(env["OPENCODE_CONFIG_CONTENT"]);
  if (!marker || !agents.includes(marker)) return undefined;
  if (mode === "plan") return agents.find((agent) => agent === "plan");
  const usable = agents.filter((agent) => agent !== marker && agent !== "plan");
  const current = openCodeAgent(response);
  return usable.find((agent) => agent === current) ?? usable[0];
}

/**
 * The text to send for a message, given the commands OpenCode listed. OpenCode runs the shell commands inside a
 * command's template without asking, and a command can pick another agent, so commands need Allow all.
 * OpenCode 1 ends the turn without an answer when a leading slash, as in a file path, names no command.
 */
export function openCodePrompt(prompt: string, commands: ReadonlySet<string> | undefined, mode: PermissionMode): string {
  const name = /^\s*\/(\S*)/.exec(prompt)?.[1];
  if (name === undefined) return prompt;
  if (commands?.has(name)) {
    if (mode === "auto") return prompt;
    throw new Error(
      `OpenCode can run shell commands inside /${name} without asking, so it was not sent. Switch to Allow all to use OpenCode commands, or describe the task in a message.`,
    );
  }
  return name === "compact" && (commands || mode === "auto") ? prompt : `Message: ${prompt}`;
}

export class OpenCodeProviderAdapter implements ProviderAdapter {
  readonly id = OPENCODE_ID;
  readonly displayName = OPENCODE_NAME;

  constructor(private readonly policyDirectory: string) {}

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const fail = (code: ProviderAdapterError["code"], message: string, cause?: unknown) => {
      const from = cause instanceof ProviderAdapterError ? cause : undefined;
      return new ProviderAdapterError({
        code, provider: OPENCODE_ID, message, cause, exitCode: from?.exitCode, stderr: from?.stderr,
      });
    };
    const resolved = resolveProviderCommand(OPENCODE_ID, options.config);
    const env = withOpenCodeBin(createProviderEnv(OPENCODE_ID, options.config, {
      baseEnv: options.baseEnv,
      overlays: [{ NO_BROWSER: "true" }],
    }));
    const binaryPath = await resolveExecutablePath(resolved.binary, env);
    if (!binaryPath) throw fail("binary_not_found", OPENCODE_MISSING_MESSAGE);

    const { signal, cleanup } = createTimeoutSignal(
      options.timeoutMs ?? options.config.catalogRefreshTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
      options.signal,
    );
    const args = acpArgs(resolved.prefixArgs);
    let cwd: string | undefined;
    let client: NdjsonProcessClient | undefined;
    let sessionId: string | undefined;
    let deletes = false;
    try {
      cwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "gomsoon-opencode-discovery-")));
      client = new NdjsonProcessClient({ provider: OPENCODE_ID, command: binaryPath, args, cwd, env });
      const rpc = { signal, jsonrpc: "2.0" as const };
      const init = await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "gomsoon", version: "0.1.0" },
      }, rpc);
      const version = isRecord(init) ? init["protocolVersion"] : undefined;
      if (typeof version === "number" && version !== 1) {
        throw fail("protocol_error", `OpenCode uses ACP protocol version ${version}, which is not supported.`);
      }
      const caps = isRecord(init) && isRecord(init["agentCapabilities"]) ? init["agentCapabilities"] : {};
      deletes = isRecord(caps["sessionCapabilities"]) && isRecord(caps["sessionCapabilities"]["delete"]);
      const session = await client.request("session/new", { cwd, mcpServers: [] }, rpc);
      if (isRecord(session) && typeof session["sessionId"] === "string") sessionId = session["sessionId"];
      if (sessionId && deletes) {
        await client.request("session/delete", { sessionId }, rpc).then(() => { sessionId = undefined; }, () => undefined);
      }

      // The ID is OpenCode's own `provider/model`, which keeps apart models that share a name.
      const models = parseGeminiAcpCatalog(session).map(({ id, label, isDefault }) =>
        ModelDescriptorSchema.parse({
          id, label, isDefault, description: id, provider: OPENCODE_ID,
          supportsReasoningEffort: false, reasoningLevels: [],
        }),
      );
      if (!models.length) throw fail("auth_required", OPENCODE_SIGNED_OUT_MESSAGE);
      const prompt = caps["promptCapabilities"];
      return {
        binaryPath,
        models,
        attachmentSupport: acpAcceptsDirectories(caps)
          ? "files"
          : isRecord(prompt) && prompt["image"] === true ? "images" : "none",
      };
    } catch (error) {
      if (signal.aborted) {
        throw fail("timeout", "Timed out while starting OpenCode over ACP. Check that 'opencode acp' works on the host.", error);
      }
      if (error instanceof ProviderAdapterError && error.code === "auth_required") throw error;
      if (error instanceof ProviderAdapterError && error.message.startsWith("OpenCode uses ACP")) throw error;
      if (error instanceof ProviderAdapterError && mapOpenCodeError(error.rpcCode, error.message) === OPENCODE_SIGNED_OUT_MESSAGE) {
        throw fail("auth_required", OPENCODE_SIGNED_OUT_MESSAGE, error);
      }
      throw fail("protocol_error", OPENCODE_START_FAILED_MESSAGE, error);
    } finally {
      cleanup();
      await client?.close();
      // OpenCode saves every session. This one was only opened to read the model list.
      if (sessionId && cwd) {
        await promisify(execFile)(
          binaryPath,
          [...args.slice(0, args.indexOf("acp")), "session", "delete", sessionId],
          { cwd, env, timeout: DELETE_SESSION_TIMEOUT_MS },
        ).catch(() => undefined);
      }
      if (!options.cwd && cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec {
    const resolved = resolveProviderCommand(OPENCODE_ID, options.config);
    const env = withOpenCodeBin(createProviderEnv(OPENCODE_ID, options.config, { baseEnv: options.baseEnv }));
    const modeId = options.modeId ?? options.profile?.modeId ?? "ask";
    return {
      provider: OPENCODE_ID,
      command: resolved.binary,
      args: acpArgs(resolved.prefixArgs),
      env: {
        ...env,
        OPENCODE_CONFIG_CONTENT: policyConfigContent(this.policyDirectory, modeId, env["OPENCODE_CONFIG_CONTENT"]),
      },
      model: options.model ?? options.profile?.model,
      modeId,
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
  }
}

/** Whether a command is the host's own OpenCode, as the built-in provider starts it. */
export function isHostOpenCode(agent: { executable: string; args: readonly string[]; env: Record<string, unknown> }): boolean {
  return basename(agent.executable) === "opencode" && agent.args.includes("acp") && Object.keys(agent.env).length === 0;
}

type Registration = { source: string; adapter: ProviderAdapter };

/** An enabled custom agent that already runs OpenCode keeps its chats, so the built-in one stays out. */
export function withOpenCode(
  entries: readonly Registration[],
  identityDirectory: string,
  custom?: { runsOpenCode(): boolean },
): readonly Registration[] {
  if (
    entries.some((entry) => entry.adapter.id === OPENCODE_ID) ||
    claimedByAnotherSource(identityDirectory, OPENCODE_ID, OPENCODE_SOURCE) ||
    custom?.runsOpenCode()
  ) return entries;
  const adapter = new OpenCodeProviderAdapter(join(identityDirectory, "opencode-policy"));
  return [...entries, { source: OPENCODE_SOURCE, adapter }];
}
