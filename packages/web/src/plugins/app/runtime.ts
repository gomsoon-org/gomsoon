/**
 * Coordinates the app parts of plugins and keeps their metadata. It holds no React and never
 * evaluates plugin code in the main document: every plugin bundle executes inside an isolated
 * sandboxed iframe (controller + per-surface frames) connected over an allowlisted RPC bridge.
 */
import { PLUGIN_APP_API, type PluginList, type PluginSummary } from "@gomsoon/protocol";
import type { AttachmentChoice, AttachmentSource, Command } from "@gomsoon/plugin-sdk/app";
import type {
  ControllerInstance,
  PluginControllerRunner,
  SurfaceInvoker,
} from "./sandbox-host.js";
import type {
  GuestAction,
  RegisteredOverlayMeta,
  RegisteredScreenMeta,
  RegisteredSidebarBadgeMeta,
  RegisteredToolRendererMeta,
  RegisteredWorkbenchTabMeta,
} from "./sandbox-protocol.js";

export interface LoadedPlugin {
  id: string;
  name: string;
  hash: string;
  code: string;
  screens: RegisteredScreenMeta[];
  settingsCount: number;
  cardsCount: number;
  controlsCount: number;
  sources: AttachmentSource[];
  commands: Command[];
  workbenchTabs: RegisteredWorkbenchTabMeta[];
  overlays: RegisteredOverlayMeta[];
  toolRenderers: RegisteredToolRendererMeta[];
  sidebarBadges: RegisteredSidebarBadgeMeta[];
}

export type Blocked = "refused" | "froze";

export interface PluginSnapshot {
  /** In the order the plugins are installed, which settles who gets a shortcut. */
  loaded: LoadedPlugin[];
  catalog: PluginSummary[];
  /** Plugins this device lets run, whether or not their code started. */
  allowed: string[];
  /** Plugins whose code has run since the app loaded; blocking one cannot take back what it began. */
  ran: string[];
  /** Plugins with code this device has not yet said yes or no to. */
  asking: Array<{ id: string; name: string; install: string }>;
  blocked: Record<string, Blocked>;
  errors: Record<string, string>;
  /** Goes up whenever a plugin may have changed, or the app may have missed something. */
  epoch: number;
  toasts: Array<{ id: number; text: string }>;
}

export interface RuntimeDeps {
  storage: Pick<Storage, "getItem" | "setItem">;
  /** Which Mac the app is talking to; answers are kept per Mac. */
  host: () => string;
  readSlice: (pluginId: string, hash: string, offset: number) => Promise<string>;
  request: (pluginId: string, name: string, input: unknown) => Promise<unknown>;
  /** Isolated runner that executes plugin bundles off the main document. */
  createController: PluginControllerRunner;
  openUrl?: (url: string) => void;
  /** How long a plugin has to leave the app responsive after it starts. */
  settleMs?: number;
}

export interface Navigator {
  openScreen(pluginId: string, screenId: string): void;
  openChat(agentId: string): void;
}

export const CONSENT_KEY = "gomsoon.plugins.consent.v1";
const STARTING_KEY = "gomsoon.plugins.starting.v1";
const TOAST_MS = 5000;
/** A long message stays longer, this much for each character. */
const TOAST_CHAR_MS = 30;
/** One early end can be the system ending the app; this many in a row are blamed on the plugin. */
const STRIKES = 2;

type Decision = "allowed" | Blocked;
type EventSubscriber = (name: string, payload: unknown) => void;

interface Running {
  plugin: LoadedPlugin;
  /** False once the plugin is gone, after which what its code still holds does nothing. */
  live: boolean;
  controller: ControllerInstance;
}

/** What went wrong, in words, whatever was thrown. */
export function message(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "it failed without saying why";
  }
}

/** What an attachment search gave, as far as the list can draw it. */
export function choicesFrom(found: unknown): AttachmentChoice[] {
  const bad = () => new Error("The plugin gave a list the app cannot show");
  if (!Array.isArray(found)) throw bad();
  return found.map((item: unknown) => {
    const { id, title, detail } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || typeof title !== "string") throw bad();
    if (detail === undefined || detail === null) return { id, title };
    if (typeof detail !== "string") throw bad();
    return { id, title, detail };
  });
}

/**
 * The next plugin's question appears where the answered one was, so a later tap of a quick series
 * would answer it unread. A tap counts only after a quiet moment.
 */
export function createAnswerGuard(now: () => number = Date.now, quietMs = 500) {
  let last = -Infinity;
  return {
    /** A question appeared. */
    shown(): void {
      last = now();
    },
    /** Whether this tap may answer it. */
    tap(): boolean {
      const at = now();
      const quiet = at - last >= quietMs;
      last = at;
      return quiet;
    },
  };
}

export function createPluginRuntime(deps: RuntimeDeps) {
  const settleMs = deps.settleMs ?? 3000;
  const running = new Map<string, Running>();
  /** Loads under way, so that one that is no longer wanted can be told apart. */
  const loading = new Map<string, { hash: string; done: Promise<void> }>();
  /**
   * Versions that failed here. One that did not arrive is fetched again when the catalog is read
   * again; one whose code ran and threw is not run again until the user asks.
   */
  const failed = new Map<string, { version: string; ran: boolean }>();
  const ran = new Set<string>();
  const listeners = new Set<() => void>();
  const surfaceEventSubscribers = new Map<string, Set<EventSubscriber>>();
  const screenInvokers = new Map<string, SurfaceInvoker>();
  let catalog: PluginSummary[] = [];
  let pluginsOn = false;
  let errors: Record<string, string> = {};
  let toasts: PluginSnapshot["toasts"] = [];
  let epoch = 0;
  let toastId = 0;
  let navigator: Navigator | null = null;
  let current: PluginSnapshot;

  const readJson = <Value,>(key: string, fallback: Value): Value => {
    try {
      return (JSON.parse(deps.storage.getItem(key) ?? "null") as Value | null) ?? fallback;
    } catch {
      return fallback;
    }
  };
  const writeJson = (key: string, value: unknown): boolean => {
    try {
      deps.storage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      // A full or closed storage loses what would be kept, not the app.
      return false;
    }
  };

  /** An answer is about one installation: the same id installed again is asked about again. */
  interface Answer {
    install: string;
    decision: Decision;
    /** Early ends of the app in a row, right after this plugin started. */
    strikes?: number;
  }
  type Consent = Record<string, Record<string, Answer>>;
  /**
   * Answers the storage would not take, each with what it was to replace. One holds until the app
   * closes, or until something else is saved in that place, as another window may.
   */
  const unsaved = new Map<string, { answer: Answer; over: string }>();
  const savedFor = (host: string, id: string): Answer | undefined => readJson<Consent>(CONSENT_KEY, {})[host]?.[id];
  const answerFor = (host: string, id: string): Answer | undefined => {
    const saved = savedFor(host, id);
    const held = unsaved.get(JSON.stringify([host, id]));
    return held && held.over === JSON.stringify(saved ?? null) ? held.answer : saved;
  };
  const answerAbout = (id: string): Answer | undefined => answerFor(deps.host(), id);
  const decisionOf = (plugin: PluginSummary): Decision | undefined => {
    const stored = answerAbout(plugin.id);
    return stored && stored.install === plugin.app?.install ? stored.decision : undefined;
  };
  const keep = (host: string, id: string, answer: Answer) => {
    const all = readJson<Consent>(CONSENT_KEY, {});
    const over = JSON.stringify(savedFor(host, id) ?? null);
    const place = JSON.stringify([host, id]);
    if (writeJson(CONSENT_KEY, { ...all, [host]: { ...all[host], [id]: answer } })) unsaved.delete(place);
    else unsaved.set(place, { answer, over });
  };
  /** Changes the answer about one installation that is allowed, if it still is. */
  const revise = (host: string, id: string, install: string, next: (answer: Answer) => Answer) => {
    const stored = answerFor(host, id);
    if (stored?.install === install && stored.decision === "allowed") keep(host, id, next(stored));
  };

  /** A plugin that is starting. `entering` until its entry has returned. */
  type Mark = [host: string, id: string, install: string, entering: boolean, start: string];
  const marks = () => readJson<Mark[]>(STARTING_KEY, []);
  /** Returns what names this start, so that another one of the same plugin keeps its own mark. */
  const mark = (host: string, id: string, install: string): string => {
    const start = Math.random().toString(36).slice(2);
    writeJson(STARTING_KEY, [...marks(), [host, id, install, true, start]]);
    return start;
  };
  const changeMark = (start: string, change: (all: Mark[], at: number) => void) => {
    const all = marks();
    const at = all.findIndex((entry) => entry[4] === start);
    if (at < 0) return;
    change(all, at);
    writeJson(STARTING_KEY, all);
  };
  const entered = (start: string) => changeMark(start, (all, at) => (all[at]![3] = false));
  /** The app was still responding a while after the start. */
  const settled = (start: string, host: string, id: string, install: string) => {
    changeMark(start, (all, at) => all.splice(at, 1));
    revise(host, id, install, ({ strikes: _, ...answer }) => answer);
  };

  // A mark left from last time means the app never got as far as removing it. One still entering
  // says which plugin it was; otherwise it could have been any of those that had just started.
  const left = marks();
  const entering = left.filter((entry) => entry[3]);
  for (const [host, id, install] of entering.length > 0 ? entering : left) {
    revise(host, id, install, (answer) => {
      const strikes = (answer.strikes ?? 0) + 1;
      return { ...answer, strikes, decision: strikes >= STRIKES ? "froze" : "allowed" };
    });
  }
  writeJson(STARTING_KEY, []);

  const wanted = () =>
    pluginsOn ? catalog.filter((plugin) => plugin.app && plugin.status === "running") : [];

  const publishState = () => {
    const asking: PluginSnapshot["asking"] = [];
    // Without a prototype: a plugin may be named like a part of every object.
    const blocked: Record<string, Blocked> = Object.create(null);
    // Also those whose daemon part is not running now, so that the answer shows and can change.
    const allowed: string[] = [];
    for (const plugin of catalog) {
      const decision = plugin.app ? decisionOf(plugin) : answerAbout(plugin.id)?.decision;
      if (decision === "allowed") allowed.push(plugin.id);
      else if (decision) blocked[plugin.id] = decision;
    }
    for (const plugin of wanted()) {
      if (!decisionOf(plugin) && plugin.app!.api <= PLUGIN_APP_API) {
        asking.push({ id: plugin.id, name: plugin.name, install: plugin.app!.install });
      }
    }
    current = {
      loaded: catalog.flatMap((plugin) => running.get(plugin.id)?.plugin ?? []),
      catalog,
      allowed,
      ran: [...ran],
      asking,
      blocked,
      errors: Object.assign(Object.create(null), errors),
      epoch,
      toasts,
    };
    for (const listener of listeners) listener();
  };

  const fail = (id: string, text: string) => {
    errors = { ...errors, [id]: text };
  };
  const clearError = (id: string) => {
    if (!(id in errors)) return;
    errors = { ...errors };
    delete errors[id];
  };

  const toast = (text: string) => {
    const id = ++toastId;
    toasts = [...toasts.slice(-2), { id, text: text.slice(0, 300) }];
    publishState();
    setTimeout(
      () => {
        toasts = toasts.filter((entry) => entry.id !== id);
        publishState();
      },
      TOAST_MS + text.slice(0, 300).length * TOAST_CHAR_MS,
    );
  };

  const handleAction = (pluginId: string, action: GuestAction) => {
    const entry = running.get(pluginId);
    if (!entry?.live) return;
    switch (action.action) {
      case "openScreen":
        navigator?.openScreen(pluginId, action.screenId);
        break;
      case "openChat":
        navigator?.openChat(action.agentId);
        break;
      case "openUrl":
        if (/^https?:\/\//i.test(action.url)) deps.openUrl?.(action.url);
        break;
      case "toast":
        toast(action.text);
        break;
    }
  };

  const requestFor = (pluginId: string, name: string, input?: unknown): Promise<unknown> => {
    const entry = running.get(pluginId);
    if (!entry?.live) {
      const summary = catalog.find((p) => p.id === pluginId);
      return Promise.reject(new Error(`${summary?.name ?? pluginId} was turned off`));
    }
    return deps.request(pluginId, name, input);
  };

  const unload = (id: string) => {
    loading.delete(id);
    const plugin = running.get(id);
    if (!plugin) return;
    running.delete(id);
    plugin.live = false;
    try {
      plugin.controller.dispose();
    } catch (error) {
      console.error(`[gomsoon] plugin ${id} failed to clean up:`, error);
    }
  };

  async function load(summary: PluginSummary): Promise<void> {
    const { id } = summary;
    const { hash, length } = summary.app!;
    const pending = { hash, done: Promise.resolve() };
    loading.set(id, pending);
    pending.done = (async () => {
      const host = deps.host();
      const version = `${summary.app!.install}/${hash}`;
      let started = false;
      try {
        let code = "";
        while (code.length < length) {
          const slice = await deps.readSlice(id, hash, code.length);
          if (loading.get(id) !== pending) return;
          if (!slice) throw new Error("The daemon sent less code than it said it would");
          code += slice;
        }
        const { install } = summary.app!;
        const start = mark(host, id, install);
        const settle = () => {
          entered(start);
          if (settleMs > 0) setTimeout(() => settled(start, host, id, install), settleMs);
          else settled(start, host, id, install);
        };
        started = true;
        ran.add(id);

        let controller: ControllerInstance;
        try {
          controller = await deps.createController({
            pluginId: id,
            pluginName: summary.name,
            code,
            epoch,
            request: (name, input) => {
              const entry = running.get(id);
              const stillStarting = loading.get(id) === pending;
              if ((!entry && !stillStarting) || (entry && !entry.live)) {
                return Promise.reject(new Error(`${summary.name} was turned off`));
              }
              return deps.request(id, name, input);
            },
            onAction: (action) => handleAction(id, action),
          });
        } finally {
          settle();
        }

        if (loading.get(id) !== pending) {
          controller.dispose();
          return;
        }

        const { manifest } = controller;
        const loadedPlugin: LoadedPlugin = {
          id,
          name: summary.name,
          hash,
          code,
          screens: manifest.screens,
          settingsCount: manifest.settingsCount,
          cardsCount: manifest.cardsCount,
          controlsCount: manifest.controlsCount,
          sources: manifest.sources.map((src) => ({
            id: src.id,
            title: src.title,
            search: (query: string) => controller.invokeSource(src.id, "search", query) as Promise<AttachmentChoice[]>,
            read: (item: string) =>
              controller.invokeSource(src.id, "read", item) as Promise<{ name: string; text: string }>,
          })),
          commands: manifest.commands.map((cmd) => ({
            id: cmd.id,
            title: cmd.title,
            ...(cmd.shortcut === undefined ? {} : { shortcut: cmd.shortcut }),
            ...(cmd.screen === undefined ? {} : { screen: cmd.screen }),
            run: () => {
              if (cmd.screen) {
                const screenInvoker = screenInvokers.get(`${id}/${cmd.screen}`);
                if (screenInvoker) return screenInvoker.invokeCommand(cmd.id);
              }
              return controller.invokeCommand(cmd.id);
            },
          })),
          workbenchTabs: manifest.workbenchTabs ?? [],
          overlays: manifest.overlays ?? [],
          toolRenderers: manifest.toolRenderers ?? [],
          sidebarBadges: manifest.sidebarBadges ?? [],
        };

        running.set(id, { plugin: loadedPlugin, live: true, controller });
        clearError(id);
      } catch (error) {
        if (loading.get(id) !== pending) return;
        failed.set(id, { version, ran: started });
        fail(id, `${summary.name} could not start in the app: ${message(error)}`);
        console.error(`[gomsoon] plugin ${id} failed in the app:`, error);
      }
      loading.delete(id);
      publishState();
    })();
    await pending.done;
  }

  /** Makes what runs match the catalog and the answers given. */
  async function apply(): Promise<void> {
    const want = new Map(wanted().map((plugin) => [plugin.id, plugin]));
    for (const id of new Set([...running.keys(), ...loading.keys()])) {
      const plugin = want.get(id);
      const hash = loading.get(id)?.hash ?? running.get(id)?.plugin.hash;
      if (!plugin || decisionOf(plugin) !== "allowed" || plugin.app!.hash !== hash) unload(id);
    }
    // What a plugin that no longer runs failed with says nothing now.
    errors = Object.fromEntries(Object.entries(errors).filter(([id]) => want.has(id)));
    // What failed is forgotten with its error, so that it is tried, and reported, when it is back.
    for (const id of [...failed.keys()]) if (!want.has(id)) failed.delete(id);
    const loads: Promise<void>[] = [];
    for (const [id, plugin] of want) {
      if (plugin.app!.api > PLUGIN_APP_API) {
        fail(id, `Update Gomsoon on this device to use ${plugin.name}`);
      } else if (decisionOf(plugin) === "allowed") {
        const pending = loading.get(id);
        if (pending) loads.push(pending.done);
        else if (!running.has(id) && failed.get(id)?.version !== `${plugin.app!.install}/${plugin.app!.hash}`) {
          loads.push(load(plugin));
        }
      }
    }
    for (const entry of running.values()) entry.controller.setEpoch(epoch);
    publishState();
    await Promise.all(loads);
  }

  publishState();

  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Call with the catalog whenever it is read again. */
    async sync(list: PluginList): Promise<void> {
      catalog = list.plugins;
      pluginsOn = list.enabled;
      epoch += 1;
      for (const [id, failure] of failed) if (!failure.ran) failed.delete(id);
      await apply();
    },
    /** The answers may have changed, such as in another window of the app. */
    refresh: (): Promise<void> => apply(),
    /** The user's answer to "run this plugin on this device?", about the installation it asked of. */
    async answer(id: string, allow: boolean, asked?: string): Promise<void> {
      const plugin = catalog.find((entry) => entry.id === id);
      // A plugin whose daemon part is not running offers no code, and can still be refused.
      const install = plugin?.app?.install ?? (plugin ? answerAbout(id)?.install : undefined);
      if (install === undefined || (asked !== undefined && asked !== install)) return;
      keep(deps.host(), id, { install, decision: allow ? "allowed" : "refused" });
      failed.delete(id);
      clearError(id);
      await apply();
    },
    /** Loads again a plugin whose code failed to start here. */
    async retry(id: string): Promise<void> {
      unload(id);
      failed.delete(id);
      clearError(id);
      await apply();
    },
    /** The app now talks to another computer: nothing of the last one's plugins stays. */
    reset(): void {
      for (const id of new Set([...running.keys(), ...loading.keys()])) unload(id);
      catalog = [];
      pluginsOn = false;
      errors = {};
      toasts = [];
      failed.clear();
      epoch += 1;
      publishState();
    },
    publish(pluginId: string, name: string, payload: unknown): void {
      const entry = running.get(pluginId);
      if (entry?.live) entry.controller.publish(name, payload);
      for (const sub of surfaceEventSubscribers.get(pluginId) ?? []) {
        try {
          sub(name, payload);
        } catch (error) {
          console.error(`[gomsoon] a surface listener of the plugin ${pluginId} failed:`, error);
        }
      }
    },
    subscribePluginEvents(pluginId: string, listener: EventSubscriber): () => void {
      const set = surfaceEventSubscribers.get(pluginId) ?? new Set<EventSubscriber>();
      set.add(listener);
      surfaceEventSubscribers.set(pluginId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) surfaceEventSubscribers.delete(pluginId);
      };
    },
    registerScreenInvoker(pluginId: string, screenId: string, invoker: SurfaceInvoker | null): void {
      const key = `${pluginId}/${screenId}`;
      if (invoker) screenInvokers.set(key, invoker);
      else screenInvokers.delete(key);
    },
    request: requestFor,
    handleAction,
    setNavigator(next: Navigator | null) {
      navigator = next;
    },
    toast,
    /** The app is being closed by the user, not by a plugin that froze it. */
    closing() {
      writeJson(STARTING_KEY, []);
    },
  };
}

export type PluginRuntime = ReturnType<typeof createPluginRuntime>;
