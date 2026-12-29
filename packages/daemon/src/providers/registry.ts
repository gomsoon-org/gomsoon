import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  accessModesFor,
  CHAT_PROVIDER_IDS,
  ChatSessionProviderSchema,
  isBuiltinProvider,
  type ProviderId,
  ProviderCatalogSnapshotSchema,
  type AgentProfile,
  type DaemonConfig,
  type ModelDescriptor,
  type ProviderCatalogSnapshot,
  type ChatSessionProvider,
} from "@gomsoon/protocol";
import { AntigravityProviderAdapter } from "./antigravity.js";
import { CustomAdapter } from "./custom.js";
import { ClaudeProviderAdapter } from "./claude.js";
import { CodexProviderAdapter } from "./codex.js";
import { toProviderStatusError } from "./errors.js";
import { GeminiProviderAdapter } from "./gemini.js";
import { MISTRAL_VIBE_ID, MISTRAL_VIBE_NAME } from "./mistral-vibe.js";
import { OPENCODE_ID, OPENCODE_NAME } from "./opencode.js";
import {
  DEFAULT_PROVIDER_BINARIES,
  applyConfiguredModels,
  collectProviderSecretValues,
} from "./launch-config.js";
import type {
  BuildProviderLaunchOptions,
  ProviderAccountLaunchOverride,
  ProviderAdapter,
  ProviderLaunchSpec,
} from "./types.js";

export interface ProviderRegistryOptions {
  adapters?: Partial<Record<ProviderId, ProviderAdapter>>;
  /** Trusted host registrations. Source is a stable host-assigned origin, never a client field. */
  registrations?: readonly { source: string; adapter: ProviderAdapter }[];
  identityDirectory?: string;
  agyCatalogFallback?: () => AsyncIterable<ProviderAccountLaunchOverride>;
  baseEnv?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface DiscoverProviderOptions {
  refresh?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const ACCOUNT_CATALOG_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;

// Antigravity advertises a base ID, but saved chats also use the full effort-specific ID.
function catalogIds(provider: ChatSessionProvider, models: readonly ModelDescriptor[]): string[] {
  return models.flatMap((model) => provider === "antigravity"
    ? [model.id, ...model.reasoningLevels.map((level) => `${model.id}-${level}`)]
    : [model.id]);
}

export class ProviderRegistry {
  private readonly getConfig: () => DaemonConfig;
  private readonly agyCatalogFallback?: ProviderRegistryOptions["agyCatalogFallback"];
  private readonly adapters: Record<ChatSessionProvider, ProviderAdapter>;
  private readonly baseEnv: NodeJS.ProcessEnv | undefined;
  private readonly now: () => Date;
  private readonly cache = new Map<ChatSessionProvider, ProviderCatalogSnapshot>();
  private readonly inFlight = new Map<ChatSessionProvider, Promise<ProviderCatalogSnapshot>>();
  private readonly accountCache = new Map<string, { at: number; ids: string[]; models?: ModelDescriptor[] }>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly sources = new Map<string, string>();
  private disposed = false;

  private readonly identityDirectory?: string;

  constructor(
    getConfig: () => DaemonConfig,
    options: ProviderRegistryOptions = {},
  ) {
    this.getConfig = getConfig;
    this.agyCatalogFallback = options.agyCatalogFallback;
    this.baseEnv = options.baseEnv;
    this.now = options.now ?? (() => new Date());
    for (const [id, adapter] of Object.entries(options.adapters ?? {})) {
      if (!isBuiltinProvider(id) || adapter?.id !== id) {
        throw new Error(`Invalid built-in adapter override: ${id}`);
      }
    }
    this.adapters = {
      claude: options.adapters?.claude ?? new ClaudeProviderAdapter(),
      codex: options.adapters?.codex ?? new CodexProviderAdapter(),
      gemini: options.adapters?.gemini ?? new GeminiProviderAdapter(),
      antigravity: options.adapters?.antigravity ?? new AntigravityProviderAdapter(),
    };
    this.identityDirectory = options.identityDirectory;
    this.register(options.registrations ?? []);
  }

  register(registrations: NonNullable<ProviderRegistryOptions["registrations"]>): () => void {
    const claims = new Map<string, string>();
    for (const { adapter, source } of registrations) {
      const id = ChatSessionProviderSchema.parse(adapter.id);
      if (this.has(id) || claims.has(id)) throw new Error(`Provider '${id}' is already registered`);
      if (!source.trim()) throw new Error(`Missing source for provider '${id}'`);
      claims.set(id, createHash("sha256").update(source).digest("hex"));
    }
    if (registrations.length) {
      const directory = this.identityDirectory;
      if (!directory) throw new Error("Provider registrations require an identity directory");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      // The daemon holds the home lock. Validate the whole batch before publishing any claim.
      const file = join(directory, "owners.json");
      let owners: Record<string, string> = {};
      try {
        owners = JSON.parse(readFileSync(file, "utf8"));
        if (!owners || typeof owners !== "object" || Array.isArray(owners)) {
          throw new Error("Invalid provider ownership file");
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      let changed = false;
      for (const [id, fingerprint] of claims) {
        if (Object.hasOwn(owners, id)) {
          if (owners[id] !== fingerprint) throw new Error(`Provider '${id}' belongs to another source`);
        } else {
          owners[id] = fingerprint;
          changed = true;
        }
      }
      if (changed) {
        const temp = file + "." + randomUUID();
        try {
          writeFileSync(temp, JSON.stringify(owners), { flag: "wx", mode: 0o600 });
          renameSync(temp, file);
        } finally {
          rmSync(temp, { force: true });
        }
      }
    }
    for (const { adapter } of registrations) {
      this.adapters[adapter.id] = adapter;
      this.sources.set(adapter.id, claims.get(adapter.id)!);
    }
    return () => {
      for (const { adapter } of registrations) {
        if (this.adapters[adapter.id] !== adapter) continue;
        this.invalidateCache(adapter.id);
        this.sources.delete(adapter.id);
        delete this.adapters[adapter.id];
      }
    };
  }

  turnHandler(provider: string) {
    return this.adapter(provider).runTurn;
  }

  prepareCustom(adapter: CustomAdapter, editing: boolean) {
    const id = adapter.id;
    if (!editing) {
      const rollback = this.register([{source:id,adapter}]);
      return { rollback, publish: () => {} };
    }
    const previous = this.adapters[id];
    if (!(previous instanceof CustomAdapter)) throw new Error("Agent identity conflict");
    return {
      rollback: () => {},
      publish: () => {
        this.adapters[id] = adapter;
        this.invalidateCache(id);
        void previous.dispose();
      },
    };
  }

  commandVersion(provider: string) {
    const adapter = this.adapters[provider];
    return adapter instanceof CustomAdapter ? adapter.commandVersion : undefined;
  }

  customSecrets(provider?: string) {
    return Object.values(this.adapters).flatMap(a =>
      a instanceof CustomAdapter && (!provider || a.id === provider) ? a.secrets : []);
  }

  source(provider: string): string | undefined {
    const adapter = this.adapters[provider];
    if (adapter instanceof CustomAdapter && !adapter.enabled) return undefined;
    return this.sources.get(provider);
  }

  has(provider: string): boolean {
    return Object.hasOwn(this.adapters, provider);
  }

  async isInstalled(provider: string): Promise<boolean> {
    const options = { config: this.getConfig(), baseEnv: this.baseEnv };
    return (await this.adapter(provider).isInstalled?.(options)) ?? true;
  }

  private adapter(provider: string): ProviderAdapter {
    if (!this.has(provider)) throw new Error(`Provider '${provider}' is not registered`);
    return this.adapters[provider];
  }

  async discoverProvider(
    provider: ChatSessionProvider,
    options: DiscoverProviderOptions = {},
  ): Promise<ProviderCatalogSnapshot> {
    if (!options.refresh) {
      const cached = this.cache.get(provider);
      const isEnabled = this.getConfig().providers?.[provider]?.enabled !== false;
      if (cached && cached.enabled === isEnabled) {
        return cached;
      }
      const existing = this.inFlight.get(provider);
      if (existing) {
        return existing;
      }
    }

    const existing = this.inFlight.get(provider);
    if (existing) {
      return existing;
    }

    const work = this.runDiscovery(provider, options);
    this.inFlight.set(provider, work);
    try {
      const snapshot = await work;
      // A login can change while the old CLI is still listing models.
      if (this.inFlight.get(provider) === work && (snapshot.available || !snapshot.enabled)) {
        this.cache.set(provider, snapshot);
      }
      return snapshot;
    } finally {
      if (this.inFlight.get(provider) === work) {
        this.inFlight.delete(provider);
      }
    }
  }

  private async runDiscovery(
    provider: ChatSessionProvider,
    options: DiscoverProviderOptions,
  ): Promise<ProviderCatalogSnapshot> {
    const adapter = this.adapter(provider);
    const config = this.getConfig();
    const providerConfig = config.providers?.[provider];
    const custom = adapter instanceof CustomAdapter ? adapter : undefined;
    const discoveredAt = this.now().toISOString();

    if (custom?.enabled === false || providerConfig?.enabled === false) {
      const disabledSnapshot = ProviderCatalogSnapshotSchema.parse({
        displayName: custom?.displayName ?? adapter.displayName,
        provider,
        enabled: false,
        available: false,
        binaryPath: null,
        models: [],
        accessModes: accessModesFor(provider),
        discoveredAt,
        error: {
          code: "disabled",
          message: `Provider '${provider}' is disabled in configuration`,
        },
      });
      return disabledSnapshot;
    }

    const controller = new AbortController();
    if (this.disposed) {
      controller.abort(new Error("Provider registry is disposed"));
    }
    this.activeControllers.add(controller);
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;

    try {
      const discovery = {
        config,
        baseEnv: this.baseEnv,
        timeoutMs: options.timeoutMs ?? config.catalogRefreshTimeoutMs,
        signal,
      };
      const result = await adapter.discoverModels(discovery).catch(async (error) => {
        if (provider !== "antigravity" || !this.agyCatalogFallback || signal.aborted) throw error;
        for await (const account of this.agyCatalogFallback()) {
          if (signal.aborted) throw error;
          try {
            return await adapter.discoverModels({ ...discovery, account });
          } catch {
            // The next eligible login may still have a readable catalog.
          }
        }
        throw error;
      });

      const models = applyConfiguredModels(provider, result.models, providerConfig);
      const snapshot = ProviderCatalogSnapshotSchema.parse({
        displayName: custom?.displayName ?? adapter.displayName,
        provider,
        enabled: true,
        available: true,
        binaryPath: custom ? null : result.binaryPath,
        attachmentSupport: result.attachmentSupport,
        models,
        discoveredAt,
        accessModes: accessModesFor(provider),
      });
      return snapshot;
    } catch (error) {
      const secretValues = collectProviderSecretValues(provider, config, this.baseEnv);
      // Do not cache transient/error snapshots so subsequent lookups recover automatically
      // and failed refreshes never overwrite a previously valid catalog.
      return ProviderCatalogSnapshotSchema.parse({
        displayName: custom?.displayName ?? adapter.displayName,
        provider,
        enabled: true,
        available: false,
        binaryPath: null,
        models: [],
        accessModes: accessModesFor(provider),
        discoveredAt,
        error: toProviderStatusError(provider, error, secretValues),
      });
    } finally {
      this.activeControllers.delete(controller);
    }
  }

  async supportsSpeed(provider: ChatSessionProvider, model: string, speed: string,
    account?: ProviderAccountLaunchOverride): Promise<boolean> {
    let models = (await this.discoverProvider(provider)).models;
    if (account?.kind === "isolated") {
      await this.modelsWithout(provider, account, model);
      models = this.accountCache.get(`${provider}:${account.accountId}`)?.models ?? [];
    }
    return models.some(m => m.id === model && m.speeds?.some(s => s.id === speed));
  }

  /**
   * The models `account` offers, when it lacks `model` although the CLI's default login has it; null
   * otherwise. A model the default list does not name, or a list that cannot be read, is left to the
   * CLI to judge.
   */
  async modelsWithout(
    provider: ChatSessionProvider,
    account: ProviderAccountLaunchOverride,
    model: string,
  ): Promise<string[] | null> {
    const usual = await this.discoverProvider(provider);
    if (!catalogIds(provider, usual.models).includes(model)) return null;

    const key = `${provider}:${account.accountId}`;
    let listed = this.accountCache.get(key);
    if (!listed || this.now().getTime() - listed.at > ACCOUNT_CATALOG_MS) {
      const config = this.getConfig();
      const controller = new AbortController();
      if (this.disposed) controller.abort(new Error("Provider registry is disposed"));
      this.activeControllers.add(controller);
      try {
        const result = await this.adapter(provider).discoverModels({
          config,
          baseEnv: this.baseEnv,
          timeoutMs: config.catalogRefreshTimeoutMs,
          signal: controller.signal,
          account,
        });
        const models = applyConfiguredModels(provider, result.models, config.providers?.[provider]);
        listed = { at: this.now().getTime(), ids: catalogIds(provider, models), models };
        this.accountCache.set(key, listed);
      } catch {
        // Remembered for a short while, so a listing that times out does not delay every turn.
        this.accountCache.set(key, { at: this.now().getTime() - ACCOUNT_CATALOG_MS + RETRY_MS, ids: [] });
        return null;
      } finally {
        this.activeControllers.delete(controller);
      }
    }
    return listed.ids.length === 0 || listed.ids.includes(model) ? null : listed.ids;
  }

  cliAgents() {
    const names: Record<string, string> = {
      claude: "Claude Code",
      codex: "Codex",
      gemini: "Gemini CLI",
      antigravity: "Antigravity",
      pi: "Pi",
      muse: "Muse Code",
      [MISTRAL_VIBE_ID]: MISTRAL_VIBE_NAME,
      copilot: "GitHub Copilot",
      fx: "fx",
      [OPENCODE_ID]: OPENCODE_NAME,
    };
    return Object.entries(this.adapters).map(([provider, adapter]) => {
      if (adapter instanceof CustomAdapter) {
        return { provider, name: adapter.displayName, catalogId: adapter.catalogId, binary: adapter.catalogBinary };
      }
      const managed = Object.hasOwn(names, provider);
      return { provider, name: managed ? names[provider] ?? provider : provider,
        binary: managed ? DEFAULT_PROVIDER_BINARIES[provider] : undefined };
    });
  }

  async discoverAll(
    options: DiscoverProviderOptions = {},
  ): Promise<ProviderCatalogSnapshot[]> {
    return Promise.all(
      [...CHAT_PROVIDER_IDS, ...Object.keys(this.adapters).filter(id => !isBuiltinProvider(id))].map((provider) => this.discoverProvider(provider, options)),
    );
  }

  buildLaunchSpec(
    provider: ChatSessionProvider,
    options: Omit<BuildProviderLaunchOptions, "config"> = {},
  ): ProviderLaunchSpec {
    const adapter = this.adapter(provider);
    if (this.getConfig().providers[provider]?.enabled === false) {
      throw new Error(`Provider '${provider}' is disabled`);
    }
    const spec = adapter.buildLaunchSpec({
      ...options,
      config: this.getConfig(),
      baseEnv: options.baseEnv ?? this.baseEnv,
    });
    if (spec.provider !== provider) throw new Error("Provider launch identity mismatch");
    return spec;
  }

  resolveProfileLaunch(
    profileId: string,
    overrides: Omit<BuildProviderLaunchOptions, "config" | "profile"> = {},
  ): ProviderLaunchSpec {
    const config = this.getConfig();
    const profile = config.agentProfiles.find((entry) => entry.id === profileId);
    if (!profile) {
      throw new Error(`Agent profile '${profileId}' not found`);
    }
    return this.buildLaunchSpec(profile.provider, {
      ...overrides,
      profile,
    });
  }

  invalidateCache(provider?: ChatSessionProvider): void {
    for (const key of this.accountCache.keys()) {
      if (!provider || key.startsWith(`${provider}:`)) this.accountCache.delete(key);
    }
    if (provider) {
      this.inFlight.delete(provider);
      this.cache.delete(provider);
      return;
    }
    this.inFlight.clear();
    this.cache.clear();
  }

  listProfiles(): AgentProfile[] {
    return [...this.getConfig().agentProfiles];
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const controller of this.activeControllers) {
      controller.abort(new Error("Daemon shutting down"));
    }
    await Promise.allSettled([...this.inFlight.values()]);
    await Promise.all(
      Object.values(this.adapters).map((adapter) => adapter.dispose?.()),
    );
  }
}
