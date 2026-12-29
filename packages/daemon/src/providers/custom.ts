import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AGENT_CATALOG, type CatalogStatus, isSensitiveEnvEntry } from "@gomsoon/protocol";
import { isOmp, launchArgs, OMP_ID, OMP_INSTALL, OMP_SETUP, withOmpBins } from "./omp.js";
import { commands } from "./catalog-commands.js";
import { z } from "zod";
import { acpAcceptsDirectories } from "../attachments/prompt.js";
import { ProviderAdapterError } from "./errors.js";
import { discoverAcpModels } from "./gemini.js";
import {
  HOPLITE_ID,
  HOPLITE_INSTALL_HINT,
  HOPLITE_SIGN_IN_HINT,
  HOPLITE_TRANSPORT,
  hopliteEnv,
  hopliteExitReason,
  isHopliteCommand,
  isMissingHopliteProject,
  watchHopliteSignIn,
} from "./hoplite.js";
import { isRecord, resolveExecutablePath } from "./launch-config.js";
import { createTimeoutSignal, NdjsonProcessClient } from "./ndjson-rpc.js";
import { isHostPi } from "./pi.js";
import { isHostOpenCode, OPENCODE_ID } from "./opencode.js";
import type { ProviderAdapter, ProviderDiscoveryOptions, BuildProviderLaunchOptions } from "./types.js";
import type { ProviderRegistry } from "./registry.js";

const value = z
  .string()
  .max(32768)
  .regex(/^[^\0]*$/);
const key = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((k) => !Object.hasOwn(Object.prototype, k));
const agentSchema = z.strictObject({
  id: z.string().regex(/^acp-[a-f0-9-]{36}$/),
  catalogId: z.string().optional(),
  commandVersion: z.string().uuid(),
  revision: z.number().int().positive(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\x00-\x1f]+$/),
  executable: value
    .trim()
    .min(1)
    .refine((s) => isAbsolute(s) || !/[\\/]/.test(s)),
  args: z.array(value).max(256),
  env: z.record(key, value),
  enabled: z.boolean(),
});
const catalogChange = z.strictObject({ id: z.string(), enabled: z.boolean().optional() });
const change = agentSchema
  .omit({ commandVersion: true, catalogId: true })
  .partial({ id: true, revision: true })
  .extend({
    env: z.record(key, value.nullable()),
  });
type Agent = z.infer<typeof agentSchema>;

const isHoplite = (agent: Pick<Agent, "executable" | "args">) => isHopliteCommand(agent.executable, agent.args);

/** Whether an entry only repeats another's Hoplite command, which has several names and locations. */
const sameHoplite = (a: Pick<Agent, "executable" | "args" | "env">, b: Pick<Agent, "executable" | "args" | "env">) =>
  isHoplite(a) && isHoplite(b) && isDeepStrictEqual([a.args, a.env], [b.args, b.env]);

function agentEnvironment(agent: Agent, base = process.env) {
  const env: Record<string, string> = {};
  for (const k of [
    "HOME",
    "PATH",
    "USER",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "PATHEXT",
  ]) {
    if (base[k]) env[k] = base[k];
  }
  Object.assign(env, agent.env);
  if (env.PATH)
    env.PATH = env.PATH.split(process.platform === "win32" ? ";" : ":")
      .filter(isAbsolute)
      .join(process.platform === "win32" ? ";" : ":");
  if (isOmp(agent)) return withOmpBins(env);
  return isHoplite(agent) ? hopliteEnv(env, base) : env;
}

export class CustomAgents {
  private readonly file: string;
  private agents: Agent[];

  constructor(home: string) {
    this.file = join(home, "custom-agents.json");
    try {
      this.agents = agentSchema.array().parse(JSON.parse(readFileSync(this.file, "utf8")));
      // A retired entry remains manageable locally with its original identity and launch settings.
      for (const agent of this.agents) {
        if (agent.catalogId && !AGENT_CATALOG.some((entry) => entry.id === agent.catalogId))
          delete agent.catalogId;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot read custom agents");
      this.agents = [];
    }
  }

  registrations() {
    return this.agents.map((agent) => ({ source: agent.id, adapter: new CustomAdapter(agent) }));
  }

  list() {
    return this.agents
      .filter((a) => !a.catalogId)
      .map(({ commandVersion: _version, ...agent }) => ({
        ...agent,
        env: Object.fromEntries(Object.keys(agent.env).map((k) => [k, null])),
      }));
  }

  runsPi() {
    return this.agents.some(agent => agent.enabled && isHostPi(agent));
  }

  runsOpenCode(): boolean {
    return this.agents.some((agent) => agent.enabled && isHostOpenCode(agent));
  }

  private manualMatch(entry: (typeof AGENT_CATALOG)[number]) {
    if (entry.kind === "builtin") return undefined;
    const { command, env } = commands[entry.id];
    return this.agents.find(
      (a) =>
        !a.catalogId &&
        ((isDeepStrictEqual([a.executable, ...a.args], command) && isDeepStrictEqual(a.env, env ?? {})) ||
          (entry.id === OMP_ID && isOmp(a)) ||
          sameHoplite(a, { executable: command[0]!, args: command.slice(1), env: env ?? {} })),
    );
  }

  /** Whether the user added this catalog agent, from the catalog or with the same command by hand. */
  hasCatalogAgent(id: string) {
    const entry = AGENT_CATALOG.find((e) => e.id === id);
    return !!entry && (this.agents.some((a) => a.catalogId === id) || !!this.manualMatch(entry));
  }

  async catalog(registry: ProviderRegistry): Promise<CatalogStatus[]> {
    const rows: Promise<CatalogStatus>[] = [];
    for (const entry of AGENT_CATALOG) {
      const agent = this.agents.find((a) => a.catalogId === entry.id) ?? this.manualMatch(entry);
      if (agent) {
        rows.push(
          resolveExecutablePath(
            agent.executable,
            isHoplite(agent) || isOmp(agent) ? agentEnvironment(agent) : process.env,
          ).then((path) => ({
            id: entry.id,
            provider: agent.id,
            enabled: agent.enabled,
            available: !!path,
            builtin: !agent.catalogId,
          })),
        );
      } else if (registry.has(entry.id)) {
        rows.push(
          registry.isInstalled(entry.id).then((available) => ({
            id: entry.id,
            provider: entry.id,
            enabled: true,
            available,
            builtin: true,
          })),
        );
      }
    }
    return Promise.all(rows);
  }

  changeCatalog(body: unknown, registry: ProviderRegistry) {
    const parsed = catalogChange.safeParse(body);
    if (!parsed.success)
      return { status: 400, message: "Expected a catalog ID and optional enabled flag." } as const;
    const { id, enabled } = parsed.data;
    const entry = AGENT_CATALOG.find((e) => e.id === id);
    if (!entry) return { status: 404, message: "Unknown catalog entry." } as const;
    const old = this.agents.find((a) => a.catalogId === id);
    if (old) {
      if (enabled === undefined) return { status: 409, message: "Already added." } as const;
      if (enabled === old.enabled) return { status: 200, agent: old } as const;
      return this.publish({ ...old, enabled, revision: old.revision + 1 }, old, registry);
    }
    if (entry.kind === "builtin" || registry.has(id) || this.manualMatch(entry))
      return { status: 409, message: "Already integrated on this host." } as const;
    if (enabled !== undefined) return { status: 404, message: "Add this agent first." } as const;
    const {
      command: [executable, ...args],
      env,
    } = commands[entry.id];
    return this.publish(
      agentSchema.parse({
        id: "acp-" + randomUUID(),
        catalogId: id,
        commandVersion: randomUUID(),
        revision: 1,
        enabled: true,
        name: entry.title,
        executable,
        args,
        env: env ?? {},
      }),
      undefined,
      registry,
    );
  }

  // A single daemon owns the home. Do not yield between revision check and publication.
  save(body: unknown, registry: ProviderRegistry) {
    const parsed = change.safeParse(body);
    if (!parsed.success)
      return {
        status: 400,
        message: "Check the agent name, executable, arguments and environment.",
      } as const;
    const { id, revision, env, ...fields } = parsed.data;
    const old = this.agents.find((a) => a.id === id);
    if (old?.catalogId || (id && !old) || revision !== old?.revision)
      return { status: 409, message: "Agent changed. Reload settings and try again." } as const;
    if (
      !id &&
      registry.has("copilot") &&
      isDeepStrictEqual([fields.executable, ...fields.args], ["copilot", "--acp"]) &&
      Object.keys(env).length === 0
    ) {
      return { status: 409, message: "GitHub Copilot is already integrated on this host." } as const;
    }
    // Also for an edit: at the next start the integrated fx would give way, and its chats would stop.
    if (
      registry.has("fx") &&
      isDeepStrictEqual([fields.executable, ...fields.args], commands.fx.command) &&
      Object.keys(env).length === 0
    ) {
      return { status: 409, message: "fx is already integrated on this host." } as const;
    }
    if (fields.enabled && registry.has("pi") && isHostPi({ ...fields, env })) {
      return { status: 409, message: "Pi is already integrated on this host." } as const;
    }
    if (fields.enabled && registry.has(OPENCODE_ID) && isHostOpenCode({ ...fields, env })) {
      return { status: 409, message: "OpenCode is already integrated on this host." } as const;
    }
    const resolved = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v ?? old?.env[k]]));
    const command = { ...fields, env: resolved as Record<string, string> };
    if (isOmp(command) && !(old && isOmp(old)) &&
        (registry.has(OMP_ID) || this.agents.some(isOmp))) {
      return { status: 409, message: "Oh My Pi is already registered on this host." } as const;
    }
    // An entry from before this check stays editable.
    if (!(old && sameHoplite(old, command)) && this.agents.some((a) => a !== old && sameHoplite(a, command))) {
      return { status: 409, message: "Hoplite is already added with this command." } as const;
    }
    // PATH and other launch variables can select a different program or account.
    const changed =
      old &&
      (old.executable !== fields.executable ||
        JSON.stringify(old.args) !== JSON.stringify(fields.args) ||
        Object.keys(old.env).length !== Object.keys(resolved).length ||
        Object.entries(resolved).some(([k, v]) => old.env[k] !== v));
    const next = agentSchema.safeParse({
      ...fields,
      commandVersion: old && !changed ? old.commandVersion : randomUUID(),
      id: id ?? "acp-" + randomUUID(),
      revision: (revision ?? 0) + 1,
      env: resolved,
    });
    if (!next.success) return { status: 400, message: "Enter values for new variables." } as const;
    return this.publish(next.data, old, registry);
  }

  private publish(agent: Agent, old: Agent | undefined, registry: ProviderRegistry) {
    const agents = old ? this.agents.map((a) => (a === old ? agent : a)) : [...this.agents, agent];
    const registration = registry.prepareCustom(new CustomAdapter(agent), !!old);
    const temp = this.file + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(agents), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      registration.rollback();
      throw error;
    } finally {
      rmSync(temp, { force: true });
    }
    this.agents = agents;
    registration.publish();
    return { status: 200, agent } as const;
  }
}

export class CustomAdapter implements ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly secrets: string[];
  private readonly controller = new AbortController();

  constructor(private readonly agent: Agent) {
    this.id = agent.id;
    this.displayName = agent.name;
    this.enabled = agent.enabled;
    // Bundled launch flags are public constants, not user credentials.
    this.secrets = agent.catalogId
      ? []
      : Object.entries(agent.env)
          .filter(([key, value]) => value && (value.length >= 4 || isSensitiveEnvEntry(key, value)))
          .map(([, value]) => value)
          .sort((a, b) => b.length - a.length);
  }

  get catalogId() {
    return this.agent.catalogId;
  }

  get catalogBinary() {
    return this.agent.catalogId ? this.agent.executable : undefined;
  }

  get commandVersion() {
    return this.agent.commandVersion;
  }

  async dispose() {
    this.controller.abort();
  }

  buildLaunchSpec(options: BuildProviderLaunchOptions) {
    if (!this.enabled || (options.modeId && options.modeId !== "ask"))
      throw new Error("Agent unavailable in this mode");
    return {
      provider: this.id,
      command: this.agent.executable,
      args: launchArgs(this.agent),
      env: agentEnvironment(this.agent, options.baseEnv),
      modeId: isOmp(this.agent) ? "default" : "ask",
      model: options.model,
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt" as const,
      ...(isOmp(this.agent) ? { protocolParams: { transport: OMP_ID } } : {}),
      ...(isHoplite(this.agent) ? { protocolParams: { transport: HOPLITE_TRANSPORT } } : {}),
    };
  }

  async discoverModels(options: ProviderDiscoveryOptions) {
    const hoplite = isHoplite(this.agent);
    const env = agentEnvironment(this.agent, options.baseEnv);
    const command = await resolveExecutablePath(this.agent.executable, env);
    if (!command)
      throw new ProviderAdapterError({
        provider: this.id,
        code: "binary_not_found",
        message: isOmp(this.agent) ? OMP_INSTALL : hoplite ? HOPLITE_INSTALL_HINT : "Agent executable not found on the host.",
      });
    const cwd = await mkdtemp(join(tmpdir(), "gomsoon-acp-"));
    const signedOut = new AbortController();
    const { signal, cleanup } = createTimeoutSignal(
      options.timeoutMs ?? 10000,
      AbortSignal.any([this.controller.signal, signedOut.signal, ...(options.signal ? [options.signal] : [])]),
    );
    let client: NdjsonProcessClient | undefined;
    try {
      signal.throwIfAborted();
      client = new NdjsonProcessClient({
        provider: this.id,
        command,
        args: launchArgs(this.agent),
        cwd,
        env: hoplite ? env : { ...env, NO_BROWSER: "true" },
      });
      if (hoplite) {
        client.child.stderr.on("data", watchHopliteSignIn(() => signedOut.abort()));
      }
      const rpc = { signal, jsonrpc: "2.0" as const };
      const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, rpc);
      if (!isRecord(init) || (init.protocolVersion !== undefined && init.protocolVersion !== 1))
        throw new Error();
      const session = await client.request("session/new", { cwd, mcpServers: [] }, rpc).catch((error) => {
        // Hoplite picks the project by the folder's repository, and this folder has none.
        if (hoplite && isMissingHopliteProject(String(error))) return null;
        throw error;
      });
      if (session === null && hoplite)
        return { binaryPath: command, models: [], attachmentSupport: "none" as const };
      if (!isRecord(session) || !session.sessionId) throw new Error();
      const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
      const attachmentSupport = acpAcceptsDirectories(caps)
        ? ("files" as const)
        : isRecord(caps.promptCapabilities) && caps.promptCapabilities.image === true
          ? ("images" as const)
          : ("none" as const);
      const models = (await discoverAcpModels(client, session, signal)).map(({ id, label, isDefault, supportsReasoningEffort, reasoningLevels, reasoningLabels, effortDiscoveryFailed, defaultReasoningLevel }) => ({
        id,
        label,
        isDefault,
        provider: this.id,
        supportsReasoningEffort, reasoningLevels, reasoningLabels, effortDiscoveryFailed, defaultReasoningLevel,
      }));
      if (isOmp(this.agent) && !models.length) throw new Error(OMP_SETUP);
      if (models.some((m) => this.secrets.some((s) => [m.id, m.label, ...m.reasoningLevels, ...Object.values(m.reasoningLabels ?? {})].some((v) => v.includes(s)))))
        throw new Error();
      return { binaryPath: command, models, attachmentSupport };
    } catch (error) {
      if (signedOut.signal.aborted)
        throw new ProviderAdapterError({ provider: this.id, code: "auth_required", message: HOPLITE_SIGN_IN_HINT });
      // Only a catalog entry has no saved values that the reason could repeat.
      if (hoplite && this.agent.catalogId && error instanceof ProviderAdapterError && error.rpcCode !== undefined)
        throw new ProviderAdapterError({
          provider: this.id,
          code: "protocol_error",
          message: `Hoplite could not open a project: ${error.message}`,
        });
      if (hoplite && !this.secrets.length && error instanceof ProviderAdapterError && error.code === "process_exit")
        throw new ProviderAdapterError({
          provider: this.id,
          code: "process_exit",
          message: `Hoplite exited with status ${error.exitCode ?? "unknown"}${hopliteExitReason(error.stderr ?? "")}`,
        });
      throw new ProviderAdapterError({
        provider: this.id,
        code: signal.aborted ? "timeout" : "protocol_error",
        message: isOmp(this.agent) ? OMP_SETUP : "Could not start the ACP agent. Check its command and sign-in on the host.",
      });
    } finally {
      cleanup();
      await client?.close();
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
