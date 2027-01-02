/**
 * Installs, starts and stops plugins. Changes to one plugin run one after another; tools exist in
 * the registry exactly while their plugin runs.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import {
  PLUGIN_APP_API,
  PLUGIN_APP_SLICE,
  type MarketCatalog,
  type MarketEntry,
  type PluginList,
  type PluginLogEntry,
  type PluginSummary,
  type PluginUpdateCheck,
} from "@gomsoon/protocol";
import { ModelDescriptorSchema } from "@gomsoon/protocol";
import type { ProviderRegistry } from "../providers/registry.js";
import type { AgentToolRegistry } from "../agent-tools/registry.js";
import { trackChildGroup, untrackChildGroup } from "../chat/chat-runtime.js";
import { compileApp, compilePlugin } from "./compile.js";
import { PluginError } from "./errors.js";
import type { CallingAgent, InterceptHookName } from "./host/messages.js";
import { InstallStore, type InstalledPlugin } from "./install-store.js";
import { PluginLog } from "./logs.js";
import { findAppEntry, findEntry, readManifest, type PluginManifest } from "./manifest.js";
import { Marketplace, takeSubfolder } from "./marketplace.js";
import { PluginProcess, signalGroup, type PluginTiming } from "./process.js";
import { checkRequirement } from "./requirement.js";
import { fetchCommit, latestCommit, parseSource, type PluginSource } from "./source.js";

const BUILD_CEILING_MS = 10 * 60_000;
const MARKET_POLL_MS = 30 * 60_000;

export interface PluginManagerOptions {
  /** `<home>/plugins`. */
  dir: string;
  appVersion: string;
  providers?: Pick<ProviderRegistry, "register">;
  registry: Pick<AgentToolRegistry, "register" | "has">;
  /** The environment plugins and their build commands run with. */
  env: NodeJS.ProcessEnv;
  /** The agent that is calling a tool. */
  agentFor(sessionId: string): CallingAgent | null;
  onSdk(pluginId: string, method: string, args: unknown): Promise<unknown>;
  onPublish(pluginId: string, name: string, payload: unknown): void;
  /** Called when the list or a status changed. */
  onChange(): void;
  /** Data a removed plugin leaves behind. */
  onRemoved(pluginId: string): Promise<void>;
  /** Whether agents get tools at all, which a plugin's tools depend on. */
  agentToolsEnabled?: () => boolean;
  /** Tests point GitHub repositories at local ones. */
  githubUrl?: (repository: string) => string;
  marketplaceFetch?: typeof fetch;
  beginTool?: (folder: string) => () => void;
  timing?: Partial<PluginTiming>;
}

interface Runtime {
  status: "starting" | "running" | "failed" | "stopped";
  error: string | null;
  manifest: PluginManifest | null;
  process: PluginProcess | null;
  tools: string[];
  unregister: Array<() => void>;
  log: PluginLog;
  /** Set while the plugin's entry runs, to give up on it. */
  loading: AbortController | null;
  app: AppPart | null;
}

interface AppPart {
  code: string;
  hash: string;
  api: number;
}

const V2_APP_API_PATTERN = /\.(workbench|overlays|sidebar|addToolRenderer)\b/;
const appPart = (code: string): AppPart => ({
  code,
  hash: createHash("sha256").update(code).digest("hex"),
  api: V2_APP_API_PATTERN.test(code) ? PLUGIN_APP_API : 1,
});

export class PluginManager {
  readonly store: InstallStore;
  private readonly runtimes = new Map<string, Runtime>();
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Which plugin gave each tool. */
  private readonly toolOwners = new Map<string, string>();
  /** The update each plugin's user was last shown; only that one may be applied. */
  private readonly shown = new Map<string, string>();
  /** Changes of the switch over all plugins, which run one after another. */
  private switching: Promise<unknown> = Promise.resolve();
  /** Set as soon as the switch over all plugins is turned off, before the change has had its turn. */
  private off = false;
  /** Counts what was asked of that switch. */
  private asked = 0;
  /** Aborted when the daemon closes. */
  private readonly closing = new AbortController();
  private readonly market: Marketplace;
  private marketTimer?: NodeJS.Timeout;
  private readonly autoUpdating = new Set<string>();
  /** A candidate can be loading before the store has switched to the new commit. */
  private readonly candidates = new Map<string, MarketEntry>();

  constructor(private readonly options: PluginManagerOptions) {
    this.store = new InstallStore(path.join(options.dir, "installed.json"));
    this.market = new Marketplace(this.store, this.closing.signal, () => this.stopBlocked(), options.marketplaceFetch);
  }

  /** Call after the built-in tools are registered, so that no plugin can take one of their names. */
  async start(): Promise<void> {
    await this.store.load();
    this.market.restore();
    await rm(this.staging(), { recursive: true, force: true }).catch((error: unknown) =>
      console.warn("[gomsoon] old plugin downloads could not be deleted:", error),
    );
    // Check before any installed marketplace code starts. Offline, use the last known blocks.
    const catalog = await this.pollMarket();
    const starting: Promise<void>[] = [];
    for (const plugin of this.store.list()) {
      // Read for the list's names; a broken manifest shows when the plugin starts.
      this.runtime(plugin.id).manifest = await readManifest(plugin.directory).catch(() => null);
      starting.push(this.queue(plugin.id, () => this.sync(plugin.id)));
    }
    this.options.onChange();
    // Restore provider identities before the daemon resumes interrupted chats.
    await Promise.all(starting);
    if (this.closing.signal.aborted) return;
    if (catalog) this.autoUpdate(catalog);
    this.marketTimer = setInterval(() => {
      void this.pollMarket().then(fresh => { if (fresh) this.autoUpdate(fresh); });
    }, MARKET_POLL_MS);
    this.marketTimer.unref();
  }

  async close(): Promise<void> {
    this.closing.abort();
    clearInterval(this.marketTimer);
    for (const id of this.runtimes.keys()) this.cancelLoad(id);
    await Promise.allSettled(this.store.list().map((plugin) => this.queue(plugin.id, () => this.halt(plugin.id))));
  }

  list(): PluginList {
    if (this.store.problem) throw new PluginError(this.store.problem.message, 409);
    return {
      enabled: this.store.enabled,
      version: this.options.appVersion,
      agentTools: this.options.agentToolsEnabled?.() ?? true,
      plugins: this.store.list().map((plugin) => this.summary(plugin)),
    };
  }

  get(id: string): PluginSummary {
    return this.summary(this.installed(id));
  }

  logs(id: string): PluginLogEntry[] {
    this.installed(id);
    return this.runtime(id).log.entries();
  }

  async install(input: string, turnOn = false): Promise<PluginSummary> {
    let source: PluginSource;
    try {
      source = parseSource(input);
    } catch (error) {
      throw new PluginError((error as Error).message);
    }
    const wasOn = this.store.enabled;
    const plugin =
      source.kind === "folder" ? await this.addFolder(source.path) : await this.download(source.repository);
    return this.finishInstall(plugin, turnOn, wasOn);
  }

  marketplace(): Promise<MarketCatalog> {
    return this.market.read();
  }

  async installMarketplace(id: string, commit: string, turnOn = false, autoUpdate = false): Promise<PluginSummary> {
    const wasOn = this.store.enabled;
    await this.market.read({ id, commit });
    const entry = this.market.approved(id, commit);
    const plugin = await this.download(entry.repository, entry, autoUpdate);
    return this.finishInstall(plugin, turnOn, wasOn);
  }

  private async finishInstall(plugin: InstalledPlugin, turnOn: boolean, wasOn: boolean): Promise<PluginSummary> {
    // Off when asked: turn them on. Turned off while the install ran: leave them off.
    if (turnOn && !wasOn && !this.store.enabled) await this.setEnabled(true);
    else await this.queue(plugin.id, () => this.sync(plugin.id));
    this.options.onChange();
    return this.get(plugin.id);
  }

  setAutoUpdate(id: string, autoUpdate: boolean): Promise<PluginSummary> {
    return this.queue(id, async () => {
      const plugin = this.installed(id);
      if (!plugin.marketplace) throw new PluginError("Only marketplace plugins can update automatically.", 409);
      await this.store.put({ ...plugin, marketplace: { ...plugin.marketplace, autoUpdate } });
      this.options.onChange();
      return this.get(id);
    });
  }

  private async pollMarket(): Promise<MarketCatalog | undefined> {
    if (!this.store.list().some(plugin => plugin.marketplace)) return;
    try {
      return await this.market.read();
    } catch (error) {
      if (!this.closing.signal.aborted) console.warn("[gomsoon] marketplace check:", (error as Error).message);
    }
  }

  private newerRelease(plugin: InstalledPlugin, entry: MarketEntry): boolean {
    // Older records only have the version in the installed manifest. Never infer it from a catalog.
    const installed = semver.valid(plugin.marketplaceVersion ?? this.runtimes.get(plugin.id)?.manifest?.version);
    const offered = semver.valid(entry.version);
    return installed !== null && offered !== null && semver.gt(offered, installed);
  }

  private autoUpdate(catalog: MarketCatalog): void {
    if (!this.on || this.closing.signal.aborted) return;
    for (const entry of catalog.entries) {
      const plugin = this.store.get(entry.id);
      if (!plugin?.enabled || !plugin.marketplace?.autoUpdate || this.autoUpdating.has(entry.id) ||
          plugin.revision?.commit === entry.commit || plugin.source.kind !== "github" ||
          plugin.source.repository !== entry.repository || plugin.marketplace.path !== entry.path ||
          !this.newerRelease(plugin, entry)) continue;
      this.autoUpdating.add(entry.id);
      void this.update(plugin, entry.commit, entry, true).catch(error => {
        this.runtimes.get(entry.id)?.log.system(`Automatic update failed: ${(error as Error).message}`);
      }).finally(() => this.autoUpdating.delete(entry.id));
    }
  }

  private blockReason(plugin: InstalledPlugin): string | undefined {
    if (plugin.marketplace && plugin.revision) return this.market.blocked(plugin.id, plugin.revision.commit);
  }

  private async stopBlocked(): Promise<void> {
    await Promise.all(this.store.list().map(async plugin => {
      const { id } = plugin;
      const candidate = this.candidates.get(id);
      const candidateBlocked = candidate && this.market.blocked(id, candidate.commit);
      const installedBlocked = this.blockReason(plugin);
      if (!candidateBlocked && !installedBlocked) return;
      if (!candidate || candidateBlocked) this.cancelLoad(id);
      await this.queue(id, async () => {
        const current = this.store.get(id);
        if (!current || current.installId !== plugin.installId) return;
        const reason = this.blockReason(current);
        if (!reason) {
          // An interrupted candidate may have stopped a previous, still safe, release.
          if (candidateBlocked && this.runtime(id).status === "stopped") await this.sync(id);
          return;
        }
        const runtime = this.runtime(id);
        if (runtime.status === "failed" && runtime.error === reason && !runtime.process) return;
        await this.halt(id);
        runtime.status = "failed";
        runtime.error = reason;
        runtime.log.system(reason);
        this.options.onChange();
      });
    }));
  }

  setEnabled(enabled: boolean): Promise<PluginList> {
    // Heard at once, even while an earlier change is still under way.
    this.off = !enabled;
    const asked = ++this.asked;
    if (!enabled) for (const id of this.runtimes.keys()) this.cancelLoad(id);
    const next = this.switching.then(() => this.turn(enabled, asked));
    this.switching = next.catch(() => {});
    return next;
  }

  private async turn(enabled: boolean, asked: number): Promise<PluginList> {
    if (!enabled) {
      // Stopped before saving: a disk that cannot be written must not keep them running.
      await Promise.allSettled([...this.runtimes.keys()].map((id) => this.queue(id, () => this.halt(id))));
    }
    try {
      await this.store.setEnabled(enabled);
    } catch (error) {
      if (enabled) throw error;
      // The switch stays as it was saved, and so must what it allows, unless more was asked since.
      if (asked === this.asked) this.off = false;
      throw this.unsaved(this.store.list().filter((entry) => entry.enabled).map((entry) => entry.id), error);
    }
    await Promise.allSettled(
      this.store.list().map((plugin) => this.queue(plugin.id, () => this.sync(plugin.id))),
    );
    this.options.onChange();
    return this.list();
  }

  /**
   * They were stopped, and the file still says they run: shown as that, not as starting for ever.
   * The refusal to answer with.
   */
  private unsaved(ids: string[], error: unknown): PluginError {
    const message = `Stopped, but that could not be saved: ${(error as Error).message}`;
    for (const id of ids) {
      const runtime = this.runtime(id);
      runtime.status = "failed";
      runtime.error = message;
    }
    this.options.onChange();
    return new PluginError(message, 409);
  }

  /** Whether the switch over all plugins lets them run. */
  private get on(): boolean {
    return this.store.enabled && !this.off;
  }

  async setPluginEnabled(id: string, enabled: boolean): Promise<PluginSummary> {
    if (!enabled) this.cancelLoad(id);
    return this.queue(id, async () => {
      const plugin = this.installed(id);
      const reason = this.blockReason(plugin);
      if (enabled && reason) throw new PluginError(reason, 409);
      // As for the switch over all of them: stopping does not wait for the disk.
      if (!enabled) await this.halt(id);
      try {
        await this.store.put({ ...plugin, enabled });
      } catch (error) {
        if (enabled) throw error;
        throw this.unsaved([id], error);
      }
      await this.sync(id);
      this.options.onChange();
      return this.get(id);
    });
  }

  /** Reads the plugin's files again and starts it anew. */
  async reload(id: string): Promise<PluginSummary> {
    return this.queue(id, async () => {
      const plugin = this.installed(id);
      const reason = this.blockReason(plugin);
      if (reason) throw new PluginError(reason, 409);
      if (!plugin.enabled) throw new PluginError("The plugin is turned off", 409);
      if (!this.on) throw new PluginError("Plugins are turned off", 409);
      await this.launch(id);
      this.options.onChange();
      return this.get(id);
    });
  }

  async remove(id: string): Promise<void> {
    this.cancelLoad(id);
    await this.queue(id, async () => {
      const plugin = this.installed(id);
      await this.halt(id);
      try {
        await this.store.remove(id);
      } catch (error) {
        throw this.unsaved([id], error);
      }
      try {
        // A folder the user pointed at stays; only the downloaded copy goes.
        if (plugin.source.kind === "github") await rm(this.installedDir(id), { recursive: true, force: true });
        await this.options.onRemoved(id);
      } finally {
        // It is off the list whatever is left behind, and the apps must stop running it.
        this.runtimes.delete(id);
        this.shown.delete(id);
        this.options.onChange();
      }
    });
  }

  async checkUpdate(id: string): Promise<PluginUpdateCheck> {
    this.shown.delete(id);
    const plugin = this.installed(id);
    if (plugin.source.kind !== "github" || !plugin.revision) {
      throw new PluginError("Only a plugin from GitHub has updates", 409);
    }
    if (plugin.marketplace) await this.market.read();
    const entry = plugin.marketplace ? this.market.approved(id, undefined, plugin) : undefined;
    if (entry && !this.newerRelease(plugin, entry)) return { current: plugin.revision, latest: null };
    const url = entry ? this.githubUrl(entry.repository) : plugin.source.url;
    const commit = entry?.commit ?? await this.latest(url);
    if (commit === plugin.revision.commit) return { current: plugin.revision, latest: null };
    const dest = path.join(this.staging(), randomUUID());
    try {
      const latest = await this.fetch(url, commit, dest);
      if (this.store.get(id)?.installId !== plugin.installId) throw new PluginError("The plugin changed.", 409);
      this.shown.set(id, latest.commit);
      return { current: plugin.revision, latest };
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  }

  /** Installs exactly `commit`, the one the user was shown. On any failure the old one stays. */
  async applyUpdate(id: string, commit: string): Promise<PluginSummary> {
    const plugin = this.installed(id);
    if (plugin.source.kind !== "github") throw new PluginError("Only a plugin from GitHub has updates", 409);
    if (this.shown.get(id) !== commit) {
      throw new PluginError("Check for updates first, then apply the commit it shows", 409);
    }
    if (plugin.marketplace) await this.market.read();
    const entry = plugin.marketplace ? this.market.approved(id, commit, plugin) : undefined;
    return this.update(plugin, commit, entry);
  }

  private async update(plugin: InstalledPlugin, commit: string, entry?: MarketEntry, automatic = false): Promise<PluginSummary> {
    const { id } = plugin;
    if (plugin.source.kind !== "github") throw new PluginError("Only a plugin from GitHub has updates", 409);
    if (entry && !this.newerRelease(plugin, entry)) {
      throw new PluginError("The marketplace release must be newer than the installed version.", 409);
    }
    const url = entry ? this.githubUrl(entry.repository) : plugin.source.url;
    const check = () => {
      const current = this.store.get(id);
      if (!current || current.installId !== plugin.installId || current.directory !== plugin.directory ||
          current.revision?.commit !== plugin.revision?.commit || JSON.stringify(current.source) !== JSON.stringify(plugin.source)) {
        throw new PluginError(`${id} changed while the update was downloading`, 409);
      }
      if (automatic && (!this.on || !current.enabled || !current.marketplace?.autoUpdate)) {
        throw new PluginError("Automatic updates were turned off.", 409);
      }
      if (this.closing.signal.aborted) throw new PluginError("Gomsoon is closing");
      return current;
    };
    const prepared = await this.prepare(url, commit, id, entry, check);
    try {
      await this.queue(id, async () => {
        const current = check();
        if (entry) this.candidates.set(id, entry);
        try {
          await this.swap(current, prepared);
          this.shown.delete(id);
        } finally {
          this.candidates.delete(id);
        }
      });
    } finally {
      // Gone already when the update went in.
      await rm(prepared.directory, { recursive: true, force: true });
    }
    this.options.onChange();
    return this.get(id);
  }

  /**
   * Puts the downloaded commit in place of the current one. Nothing is saved until the new
   * version has started, so a failure, a switch turned off or a quit meanwhile keeps the old one.
   */
  private async swap(current: InstalledPlugin, prepared: Awaited<ReturnType<PluginManager["prepare"]>>): Promise<void> {
    const { id } = current;
    const { commit } = prepared.revision;
    if (current.revision?.commit === commit) return;
    if (prepared.entry) this.market.assertApproved(prepared.entry, prepared.manifest);
    const dest = path.join(this.installedDir(id), commit);
    const next: InstalledPlugin = {
      ...current, directory: dest, revision: prepared.revision,
      ...(prepared.entry && { marketplaceVersion: prepared.entry.version }),
    };
    const runtime = this.runtime(id);
    // Set before stopping the old copy, so that turning it off meanwhile is heard.
    const loading = new AbortController();
    runtime.loading = loading;
    let kept = false;
    try {
      await this.halt(id);
      // What the old version failed with says nothing about the new one.
      runtime.status = "stopped";
      runtime.error = null;
      await rm(dest, { recursive: true, force: true });
      await rename(prepared.directory, dest);
      if (this.on && current.enabled) {
        const outcome = await this.launch(id, next, loading);
        if (outcome === "cancelled") {
          throw new PluginError(`${id} was turned off while the new version started, so it was not updated`, 409);
        }
        if (outcome === "failed") {
          throw new PluginError(`The new version did not start, so the old one is kept: ${runtime.error}`);
        }
      }
      if (prepared.entry) this.market.assertApproved(prepared.entry, prepared.manifest);
      await this.store.put(next);
      runtime.manifest = prepared.manifest;
      kept = true;
    } finally {
      runtime.loading = null;
      if (!kept) {
        await this.halt(id);
        await rm(dest, { recursive: true, force: true });
        runtime.status = "stopped";
        runtime.error = null;
        runtime.manifest = await readManifest(current.directory).catch(() => null);
        // Turned off: whoever asked for that decides what runs.
        if (!loading.signal.aborted) await this.sync(id);
      }
    }
    await rm(current.directory, { recursive: true, force: true });
  }

  /** Answers a request from the plugin's own screen. */
  request(id: string, name: string, input: unknown): Promise<unknown> {
    this.installed(id);
    const runtime = this.runtime(id);
    if (runtime.status !== "running" || !runtime.process) throw new PluginError("The plugin is not running", 409);
    return runtime.process.request(name, input);
  }

  /** Passes an event to every running plugin that listens to it. */
  emit(name: string, payload: unknown): void {
    for (const runtime of this.runtimes.values()) {
      if (runtime.status === "running") runtime.process?.emit(name, payload);
    }
  }

  hasInterceptHook(name: InterceptHookName): boolean {
    if (!this.on) return false;
    for (const plugin of this.store.list()) {
      const runtime = this.runtimes.get(plugin.id);
      if (runtime?.status === "running" && runtime.process?.hasHook(name)) return true;
    }
    return false;
  }

  /**
   * Runs `beforePromptSend` intercept hooks in install order with strict per-plugin timeout.
   * Fails open on timeout or plugin error so a stalled plugin never hangs a chat turn.
   */
  async runBeforePromptSend(context: {
    agent: {
      id: string;
      workspaceId: string;
      directory: string;
      provider: string;
      title: string;
      mode: string;
    };
    prompt: string;
    attachmentCount: number;
  }): Promise<{ blocked: boolean; prompt: string; reason?: string; blockedBy?: string }> {
    let prompt = context.prompt;
    if (!this.on) return { blocked: false, prompt };
    const MAX_PROMPT_CHARS = 1_000_000;
    const hookMs = this.options.timing?.hookMs ?? 2_000;
    const deadline = Date.now() + Math.max(hookMs * 2, 200);
    for (const plugin of this.store.list()) {
      const runtime = this.runtimes.get(plugin.id);
      if (runtime?.status !== "running" || !runtime.process?.hasHook("beforePromptSend")) continue;
      if (Date.now() >= deadline) {
        runtime.log.system("beforePromptSend skipped: total hook budget exceeded");
        break;
      }
      try {
        const raw = await runtime.process.invokeHook("beforePromptSend", { ...context, prompt });
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const result = raw as Record<string, unknown>;
        if (typeof result["prompt"] === "string" && result["prompt"].length <= MAX_PROMPT_CHARS) {
          prompt = result["prompt"];
        }
        if (result["block"] === true) {
          const reason =
            typeof result["reason"] === "string" && result["reason"].trim()
              ? result["reason"].trim().slice(0, 500)
              : `Blocked by plugin ${runtime.manifest?.name ?? plugin.id}`;
          return { blocked: true, prompt, reason, blockedBy: plugin.id };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        runtime.log.system(`beforePromptSend failed open: ${msg}`);
      }
    }
    return { blocked: false, prompt };
  }

  /**
   * Runs `beforePermissionPrompt` intercept hooks in install order with strict per-plugin timeout.
   * Allows only `action: "deny"` and warning notes; auto-approval is never honored.
   * Fails safe (falls back to asking the user) on timeout or plugin error.
   */
  async runBeforePermissionPrompt(context: {
    agent: {
      id: string;
      workspaceId: string;
      directory: string;
      provider: string;
      title: string;
      mode: string;
    };
    permission: {
      id: string;
      tool: string;
      summary: string | null;
      command: string | null;
      input: string | null;
    };
  }): Promise<{
    denied: boolean;
    reason?: string;
    deniedBy?: string;
    notes: Array<{ pluginId: string; pluginName: string; note: string }>;
  }> {
    const notes: Array<{ pluginId: string; pluginName: string; note: string }> = [];
    if (!this.on) return { denied: false, notes };
    const hookMs = this.options.timing?.hookMs ?? 2_000;
    const deadline = Date.now() + Math.max(hookMs * 2, 200);
    for (const plugin of this.store.list()) {
      const runtime = this.runtimes.get(plugin.id);
      if (runtime?.status !== "running" || !runtime.process?.hasHook("beforePermissionPrompt")) continue;
      if (Date.now() >= deadline) {
        runtime.log.system("beforePermissionPrompt skipped: total hook budget exceeded");
        break;
      }
      const pluginName = runtime.manifest?.name ?? plugin.id;
      try {
        const raw = await runtime.process.invokeHook("beforePermissionPrompt", context);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const result = raw as Record<string, unknown>;
        if (typeof result["note"] === "string" && result["note"].trim()) {
          notes.push({ pluginId: plugin.id, pluginName, note: result["note"].trim().slice(0, 500) });
        }
        // Explicitly never honor auto-approval fields; only "deny" is permitted.
        if (result["action"] === "deny") {
          const reason =
            typeof result["reason"] === "string" && result["reason"].trim()
              ? result["reason"].trim().slice(0, 500)
              : `Denied by plugin ${pluginName}`;
          runtime.log.system(`beforePermissionPrompt denied ${context.permission.tool}: ${reason}`);
          return { denied: true, reason, deniedBy: plugin.id, notes };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        runtime.log.system(`beforePermissionPrompt failed safe: ${msg}`);
      }
    }
    return { denied: false, notes };
  }

  /**
   * Runs `beforeToolDisplay` intercept hooks in install order with strict per-plugin timeout.
   * Fails open on timeout or plugin error so tool rendering is never blocked.
   */
  async runBeforeToolDisplay(context: {
    agent: {
      id: string;
      workspaceId: string;
      directory: string;
      provider: string;
      title: string;
      mode: string;
    };
    toolCall: {
      id: string;
      name: string;
      kind?: string;
      status: string;
      summary: string;
      title?: string;
      badge?: string;
      collapsed?: boolean;
      hidden?: boolean;
    };
  }): Promise<{
    summary: string;
    pluginDisplay?: { title?: string; summary?: string; badge?: string; collapsed?: boolean; hidden?: boolean };
  }> {
    let summary = context.toolCall.summary;
    const display: { title?: string; summary?: string; badge?: string; collapsed?: boolean; hidden?: boolean } = {};
    if (context.toolCall.title !== undefined) display.title = context.toolCall.title;
    if (context.toolCall.badge !== undefined) display.badge = context.toolCall.badge;
    if (context.toolCall.collapsed !== undefined) display.collapsed = context.toolCall.collapsed;
    if (context.toolCall.hidden !== undefined) display.hidden = context.toolCall.hidden;

    if (!this.on) {
      return { summary, ...(Object.keys(display).length ? { pluginDisplay: display } : {}) };
    }
    const hookMs = this.options.timing?.hookMs ?? 2_000;
    const deadline = Date.now() + Math.max(hookMs * 2, 200);
    for (const plugin of this.store.list()) {
      const runtime = this.runtimes.get(plugin.id);
      if (runtime?.status !== "running" || !runtime.process?.hasHook("beforeToolDisplay")) continue;
      if (Date.now() >= deadline) {
        runtime.log.system("beforeToolDisplay skipped: total hook budget exceeded");
        break;
      }
      try {
        const raw = await runtime.process.invokeHook("beforeToolDisplay", {
          ...context,
          toolCall: { ...context.toolCall, summary, ...display },
        });
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const result = raw as Record<string, unknown>;
        if (typeof result["summary"] === "string") {
          summary = result["summary"].slice(0, 500);
          display.summary = summary;
        }
        if (typeof result["title"] === "string") display.title = result["title"].slice(0, 160);
        if (typeof result["badge"] === "string") display.badge = result["badge"].slice(0, 64);
        if (typeof result["collapsed"] === "boolean") display.collapsed = result["collapsed"];
        if (typeof result["hidden"] === "boolean") display.hidden = result["hidden"];
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        runtime.log.system(`beforeToolDisplay failed open: ${msg}`);
      }
    }
    return { summary, ...(Object.keys(display).length ? { pluginDisplay: display } : {}) };
  }

  private async addFolder(directory: string): Promise<InstalledPlugin> {
    try {
      if (!(await stat(directory)).isDirectory()) throw new Error();
    } catch {
      throw new PluginError(`${directory} is not a folder`);
    }
    const manifest = await readManifest(directory);
    this.checkVersion(manifest);
    return this.queue(manifest.id, async () => {
      if (this.store.get(manifest.id)) {
        throw new PluginError(`A plugin named ${manifest.id} is installed already`, 409);
      }
      const plugin: InstalledPlugin = {
        id: manifest.id,
        source: { kind: "folder", path: directory },
        directory,
        revision: null,
        enabled: true,
        installId: randomUUID(),
      };
      await this.store.put(plugin);
      this.runtime(plugin.id).manifest = manifest;
      return plugin;
    });
  }

  private githubUrl(repository: string): string {
    return this.options.githubUrl?.(repository) ?? `https://github.com/${repository}.git`;
  }

  private async download(repository: string, entry?: MarketEntry, autoUpdate = false): Promise<InstalledPlugin> {
    // Never stage a replacement over an existing installation whose record could not be read.
    if (this.store.problem) throw new PluginError(this.store.problem.message, 409);
    const url = this.githubUrl(repository);
    const commit = entry?.commit ?? await this.latest(url);
    const prepared = await this.prepare(url, commit, null, entry);
    const id = prepared.manifest.id;
    return this.queue(id, async () => {
      if (this.store.get(id)) throw new PluginError(`A plugin named ${id} is installed already`, 409);
      const dest = path.join(this.installedDir(id), commit);
      await mkdir(this.installedDir(id), { recursive: true, mode: 0o700 });
      if (entry) this.market.assertApproved(entry, prepared.manifest);
      await rm(dest, { recursive: true, force: true });
      await rename(prepared.directory, dest);
      const plugin: InstalledPlugin = {
        id,
        source: { kind: "github", repository, url },
        ...(entry && { marketplace: { autoUpdate, path: entry.path }, marketplaceVersion: entry.version }),
        directory: dest,
        revision: prepared.revision,
        enabled: true,
        installId: randomUUID(),
      };
      try {
        await this.store.put(plugin);
      } catch (error) {
        await rm(dest, { recursive: true, force: true });
        throw error;
      }
      this.runtime(id).manifest = prepared.manifest;
      return plugin;
    }).finally(() => rm(prepared.directory, { recursive: true, force: true }));
  }

  /** Downloads `commit` to the staging folder, checks it and runs its build commands. */
  private async prepare(url: string, commit: string, expectedId: string | null, entry?: MarketEntry, check?: () => void) {
    const directory = path.join(this.staging(), randomUUID());
    const checkout = entry?.path ? directory + "-checkout" : directory;
    let built: string | null = null;
    try {
      const revision = await this.fetch(url, commit, checkout);
      if (entry?.path) await takeSubfolder(checkout, entry.path, directory);
      const manifest = await readManifest(directory);
      if (entry) this.market.assertApproved(entry, manifest);
      if (expectedId && manifest.id !== expectedId) {
        throw new PluginError(`The new version is the plugin ${manifest.id}, not ${expectedId}`);
      }
      // Checked before its build runs, which need not happen for an install that will be refused.
      if (!expectedId && this.store.get(manifest.id)) {
        throw new PluginError(`A plugin named ${manifest.id} is installed already`, 409);
      }
      this.checkVersion(manifest);
      await findEntry(directory);
      built = manifest.id;
      const setup = async (signal: AbortSignal) => {
        for (const command of manifest.build) {
          check?.();
          if (entry) this.market.assertApproved(entry, manifest);
          await this.build(manifest.id, command, directory, signal);
        }
      };
      if (entry) await this.market.build(entry, setup);
      else await setup(this.closing.signal);
      if (entry && manifest.build.length) this.market.assertApproved(entry, await readManifest(directory));
      // An update that cannot compile must not replace a version that runs.
      if (expectedId) await this.compiles(directory);
      return { directory, manifest, revision, entry };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      // The log of a plugin that never got installed cannot be opened.
      if (built && !this.store.get(built)) this.runtimes.delete(built);
      throw error;
    } finally {
      if (checkout !== directory) await rm(checkout, { recursive: true, force: true });
    }
  }

  private async compiles(directory: string): Promise<void> {
    const bundle = path.join(this.staging(), `${randomUUID()}.mjs`);
    try {
      await compilePlugin(await findEntry(directory), directory, bundle);
      const app = await findAppEntry(directory);
      if (app) await compileApp(app, directory);
    } finally {
      await rm(bundle, { force: true });
    }
  }

  /** Runs one build command in its own process group, so that it can be stopped with what it starts. */
  private build(id: string, [program, ...args]: string[], cwd: string, closing: AbortSignal): Promise<void> {
    const log = this.runtime(id).log;
    log.system(`Running ${[program, ...args].join(" ")}`);
    const why = () => this.closing.signal.aborted ? "Gomsoon is closing" : "The marketplace withdrew this release";
    if (closing.aborted) return Promise.reject(new PluginError(why()));
    return new Promise((resolve, reject) => {
      const child = spawn(program!, args, { cwd, env: this.options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const pid = child.pid ?? 0;
      // The cause is often at the start of what failed, the verdict at its end.
      let head = "";
      let tail = "";
      let ended: string | null = null;
      for (const stream of ["stdout", "stderr"] as const) {
        child[stream].setEncoding("utf8").on("data", (chunk: string) => {
          log.write(stream, chunk);
          if (head.length < 400) {
            const taken = chunk.slice(0, 400 - head.length);
            head += taken;
            chunk = chunk.slice(taken.length);
          }
          tail = (tail + chunk).slice(-400);
        });
      }
      const stop = (why: string) => {
        ended ??= why;
        signalGroup(pid, "SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const timer = setTimeout(() => stop("it took longer than 10 minutes"), BUILD_CEILING_MS);
      const close = () => stop(why());
      closing.addEventListener("abort", close, { once: true });
      trackChildGroup(pid);
      const done = (failure: string | null) => {
        clearTimeout(timer);
        closing.removeEventListener("abort", close);
        untrackChildGroup(pid);
        log.flush();
        if (!failure) return resolve();
        log.system(`${program} failed: ${failure}`);
        const printed = (head.length < 400 || !tail ? head + tail : `${head}\n…\n${tail}`).trim();
        reject(new PluginError(`The build command ${program} failed: ${printed || failure}`));
      };
      child.on("error", (error) => done(error.message));
      // Whatever it left running goes with it, which also closes the pipes it held.
      child.on("exit", () => signalGroup(pid, "SIGKILL"));
      child.on("close", (code, signal) =>
        done(ended ?? (code === 0 ? null : signal ? `it was stopped by ${signal}` : `it exited with code ${code}`)),
      );
    });
  }

  private async latest(url: string): Promise<string> {
    try {
      return await latestCommit(url);
    } catch (error) {
      throw new PluginError((error as Error).message);
    }
  }

  private async fetch(url: string, commit: string, dest: string) {
    try {
      return await fetchCommit(url, commit, dest);
    } catch (error) {
      throw new PluginError((error as Error).message);
    }
  }

  private checkVersion(manifest: PluginManifest): void {
    const check = checkRequirement(manifest.requirement, this.options.appVersion);
    if (!check.ok) throw new PluginError(check.reason);
  }

  /** Makes it run or not, as the switches say. Read when the change runs, not when it was asked. */
  private async sync(id: string): Promise<void> {
    const wanted = this.on && this.store.get(id)?.enabled === true;
    if (!wanted) return this.halt(id);
    const status = this.runtimes.get(id)?.status;
    if (status !== "running" && status !== "starting") await this.launch(id);
  }

  /**
   * Starts the plugin, stopping a running copy first. A failure is recorded, not thrown.
   * `candidate` is a version that is not saved yet.
   */
  private async launch(
    id: string,
    candidate?: InstalledPlugin,
    loading = new AbortController(),
  ): Promise<"running" | "failed" | "cancelled"> {
    const runtime = this.runtime(id);
    // Set before stopping the old copy, so that turning it off meanwhile is heard.
    runtime.loading = loading;
    await this.halt(id);
    const plugin = candidate ?? this.store.get(id);
    if (!plugin || loading.signal.aborted || this.closing.signal.aborted) return "cancelled";
    runtime.status = "starting";
    runtime.error = null;
    this.options.onChange();
    try {
      const reason = this.blockReason(plugin);
      if (reason) throw new PluginError(reason, 409);
      const manifest = await readManifest(plugin.directory);
      if (manifest.id !== id) throw new PluginError(`The plugin folder now holds ${manifest.id}, not ${id}`);
      runtime.manifest = manifest;
      this.checkVersion(manifest);
      const entry = await findEntry(plugin.directory);
      const bundle = path.join(this.options.dir, "run", `${id}.mjs`);
      await compilePlugin(entry, plugin.directory, bundle);
      const appEntry = await findAppEntry(plugin.directory);
      runtime.app = appEntry ? appPart(await compileApp(appEntry, plugin.directory)) : null;
      const release = candidate && this.candidates.get(id);
      if (release) this.market.assertApproved(release, manifest);
      runtime.log.system("Starting");
      let started: Awaited<ReturnType<typeof PluginProcess.start>> | null = null;
      started = await PluginProcess.start({
        id,
        directory: plugin.directory,
        bundle,
        log: runtime.log,
        env: this.options.env,
        timing: this.options.timing,
        signal: loading.signal,
        onSdk: (method, args) => this.options.onSdk(id, method, args),
        onPublish: (name, payload) => this.options.onPublish(id, name, payload),
        onCrash: (reason) => {
          if (runtime.process !== started?.process) return;
          this.unregister(runtime);
          // The process stays here until `halt` has waited for everything it left behind.
          runtime.status = "failed";
          runtime.error = `${reason}. See the plugin's log.`;
          this.options.onChange();
        },
      });
      runtime.process = started.process;
      try {
        this.register(id, runtime, started.tools);
        if (started.providers?.length) {
          if (!this.options.providers) throw new PluginError("Provider registration is unavailable");
          const source = JSON.stringify(["plugin", id, plugin.source.kind,
            plugin.source.kind === "folder" ? plugin.source.path : plugin.source.repository]);
          const worker = started.process;
          runtime.unregister.push(this.options.providers.register(started.providers.map(spec => ({
            source,
            adapter: {
              id: spec.id,
              async discoverModels() {
                return {
                  binaryPath: plugin.directory,
                  models: (spec.models ?? []).map(model => ModelDescriptorSchema.parse({ ...model, provider: spec.id })),
                };
              },
              buildLaunchSpec() { throw new Error("Plugin providers run in their plugin process"); },
              runTurn: (prompt, callbacks) => worker.runTurn(spec.id, prompt, callbacks),
            },
          }))));
        }
      } catch (error) {
        this.unregister(runtime);
        runtime.process = null;
        await started.process.stop();
        throw error;
      }
      if (!started.process.running) throw new PluginError("The plugin exited while it started");
      runtime.status = "running";
      runtime.log.system(`Running with ${started.tools.length} tool(s)`);
    } catch (error) {
      if (loading.signal.aborted) {
        // Turned off while it loaded: not a fault of the plugin.
        runtime.status = "stopped";
      } else {
        runtime.status = "failed";
        runtime.error = error instanceof Error ? error.message : String(error);
        runtime.log.system(`Could not start: ${runtime.error}`);
        if (!(error instanceof PluginError)) console.error(`[gomsoon] plugin ${id} failed to start:`, error);
      }
    } finally {
      runtime.loading = null;
    }
    this.options.onChange();
    if (loading.signal.aborted) return "cancelled";
    return runtime.status === "failed" ? "failed" : "running";
  }

  private register(id: string, runtime: Runtime, tools: Awaited<ReturnType<typeof PluginProcess.start>>["tools"]) {
    for (const tool of tools) {
      const owner = this.toolOwners.get(tool.name);
      if (owner) throw new PluginError(`The tool ${tool.name} is given by both ${owner} and ${id}`);
      if (this.options.registry.has(tool.name)) {
        throw new PluginError(`The tool ${tool.name} is one of Gomsoon's own`);
      }
    }
    const name = runtime.manifest?.name ?? id;
    for (const tool of tools) {
      runtime.unregister.push(
        this.options.registry.register({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as Parameters<AgentToolRegistry["register"]>[0]["inputSchema"],
          access: tool.access,
          preview: (args) => ({ summary: `Run ${tool.name} from the plugin ${name}`, details: args }),
          handler: (args, context) => {
            const process = runtime.process;
            if (!process || runtime.status !== "running") throw new Error(`The plugin ${name} is not running`);
            const agent = this.options.agentFor(context.callerSessionId);
            if (!agent) throw new Error("The calling agent was not found");
            return process.call(tool.name, args, agent, this.options.beginTool?.(agent.directory));
          },
        }),
      );
      this.toolOwners.set(tool.name, id);
      runtime.tools.push(tool.name);
    }
  }

  private unregister(runtime: Runtime): void {
    for (const remove of runtime.unregister.splice(0)) remove();
    for (const tool of runtime.tools.splice(0)) this.toolOwners.delete(tool);
  }

  private cancelLoad(id: string): void {
    this.runtimes.get(id)?.loading?.abort();
  }

  /** Stops it if it runs; its tools go first, so that no new call reaches it. */
  private async halt(id: string): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    this.unregister(runtime);
    const process = runtime.process;
    if (runtime.status !== "failed") runtime.status = "stopped";
    if (process) {
      await process.stop();
      // Let go of only now, so that a failed stop can be tried again.
      if (runtime.process === process) runtime.process = null;
    }
    if (runtime.status === "stopped") runtime.error = null;
  }

  private summary(plugin: InstalledPlugin): PluginSummary {
    const runtime = this.runtime(plugin.id);
    const status: PluginSummary["status"] = !this.store.enabled
      ? "off"
      : !plugin.enabled
        ? "disabled"
        : runtime.status === "stopped"
          ? "starting"
          : runtime.status;
    return {
      id: plugin.id,
      name: runtime.manifest?.name ?? plugin.id,
      description: runtime.manifest?.description ?? null,
      version: runtime.manifest?.version ?? null,
      source:
        plugin.source.kind === "folder"
          ? { kind: "folder", path: plugin.source.path }
          : { kind: "github", repository: plugin.source.repository },
      revision: plugin.revision,
      ...(plugin.marketplace && { marketplace: { ...plugin.marketplace } }),
      requirement: runtime.manifest?.requirement ?? null,
      enabled: plugin.enabled,
      status,
      error: status === "failed" ? runtime.error : null,
      tools: [...runtime.tools],
      app:
        status === "running" && runtime.app
          ? { hash: runtime.app.hash, length: runtime.app.code.length, api: runtime.app.api, install: plugin.installId }
          : null,
    };
  }

  /** Part of the code the app runs, of the version the app was told about. */
  appSlice(id: string, hash: string, offset: number): string {
    const summary = this.get(id);
    const app = this.runtimes.get(id)?.app;
    if (!app || summary.app?.hash !== hash) {
      throw new PluginError("The plugin changed since the app asked for it", 409);
    }
    return app.code.slice(offset, offset + PLUGIN_APP_SLICE);
  }

  private installed(id: string): InstalledPlugin {
    const plugin = this.store.get(id);
    if (!plugin) throw new PluginError(`No plugin named ${id} is installed`, 404);
    return plugin;
  }

  private runtime(id: string): Runtime {
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = { status: "stopped", error: null, manifest: null, process: null, tools: [], unregister: [], log: new PluginLog(), loading: null, app: null };
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(id) ?? Promise.resolve()).then(work);
    const settled = next.catch(() => {});
    this.queues.set(id, settled);
    void settled.then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    return next;
  }

  private staging(): string {
    return path.join(this.options.dir, "staging");
  }

  private installedDir(id: string): string {
    return path.join(this.options.dir, "installed", id);
  }
}
