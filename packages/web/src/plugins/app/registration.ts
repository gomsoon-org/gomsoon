/**
 * Shared plugin UI registration and validation used by both the sandboxed guest runtime and
 * runtime lifecycle tests so registration rules have a single source of truth.
 */
import type {
  App,
  AttachmentSource,
  ChatProps,
  Command,
  OverlayWidget,
  Result,
  Screen,
  SidebarStatusBadge,
  ToolCardRenderer,
  Ui,
  WorkbenchTab,
} from "@gomsoon/plugin-sdk/app";
import type { ComponentType } from "react";
import type { GuestAction, PluginManifestSnapshot } from "./sandbox-protocol.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const HTTP_URL = /^https?:\/\//i;

export interface PluginRegistry {
  screens: Screen[];
  settings: ComponentType[];
  cards: ComponentType<ChatProps>[];
  controls: ComponentType<ChatProps>[];
  sources: AttachmentSource[];
  commands: Command[];
  workbenchTabs: WorkbenchTab[];
  overlays: OverlayWidget[];
  toolRenderers: ToolCardRenderer[];
  sidebarBadges: SidebarStatusBadge[];
}

export interface RegistrarDeps {
  pluginId: string;
  pluginName: string;
  ui: Ui;
  isLive: () => boolean;
  request: (name: string, input?: unknown) => Promise<unknown>;
  subscribe: (name: string, listener: (payload: unknown) => void) => () => void;
  useRequest: <Output = unknown>(name: string, input?: unknown, options?: { refreshOn?: string[] }) => Result<Output>;
  onAction: (action: GuestAction) => void;
}

export function createPluginRegistrar(deps: RegistrarDeps) {
  const registry: PluginRegistry = {
    screens: [],
    settings: [],
    cards: [],
    controls: [],
    sources: [],
    commands: [],
    workbenchTabs: [],
    overlays: [],
    toolRenderers: [],
    sidebarBadges: [],
  };
  const open = { value: true };

  const collect = <Item,>(list: Item[], item: Item) => {
    if (!open.value) throw new Error("A plugin adds things while its entry runs, not later");
    list.push(item);
  };
  const component = <Value,>(value: Value): Value => {
    if (typeof value !== "function" && (typeof value !== "object" || value === null)) {
      throw new Error("A component is missing");
    }
    return value;
  };
  const named = <Item extends { id: string; title: string }>(list: Item[], item: Item): Item => {
    if (!ID.test(item.id)) throw new Error(`"${item.id}" is not a valid id: use letters, digits and hyphens`);
    if (list.some((other) => other.id === item.id)) throw new Error(`The id ${item.id} is used twice`);
    if (typeof item.title !== "string" || !item.title.trim()) throw new Error(`${item.id} needs a title`);
    return item;
  };

  const openUrl = (url: string) => {
    if (!HTTP_URL.test(url)) throw new Error("Only http and https addresses can be opened");
    if (deps.isLive()) deps.onAction({ action: "openUrl", url });
  };

  const app: App = Object.freeze({
    plugin: Object.freeze({ id: deps.pluginId, name: deps.pluginName }),
    ui: deps.ui,
    screens: {
      add: ({ id, title, component: view, sidebar }: Screen) => {
        const copy = { id, title, component: component(view), ...(sidebar === undefined ? {} : { sidebar }) };
        collect(registry.screens, named(registry.screens, copy));
      },
    },
    settings: { add: (view: ComponentType) => collect(registry.settings, component(view)) },
    chat: {
      addCard: (card: ComponentType<ChatProps>) => collect(registry.cards, component(card)),
      addToolRenderer: (renderer: ToolCardRenderer) => {
        const { id, title, toolNames, component: view } = renderer;
        if (
          !Array.isArray(toolNames) ||
          toolNames.length === 0 ||
          toolNames.length > 50 ||
          !toolNames.every((n) => typeof n === "string" && n.trim() && n.trim().length <= 128)
        ) {
          throw new Error(`${id} needs 1 to 50 valid tool names`);
        }
        const copy: ToolCardRenderer = {
          id,
          title,
          toolNames: toolNames.map((n) => n.trim()),
          component: component(view),
        };
        collect(registry.toolRenderers, named(registry.toolRenderers, copy));
      },
    },
    workbench: {
      addTab: ({ id, title, component: view }: WorkbenchTab) => {
        const copy: WorkbenchTab = { id, title, component: component(view) };
        collect(registry.workbenchTabs, named(registry.workbenchTabs, copy));
      },
    },
    overlays: {
      add: ({ id, title, component: view, defaultCollapsed }: OverlayWidget) => {
        const copy: OverlayWidget = {
          id,
          title,
          component: component(view),
          ...(defaultCollapsed === undefined ? {} : { defaultCollapsed: Boolean(defaultCollapsed) }),
        };
        collect(registry.overlays, named(registry.overlays, copy));
      },
    },
    sidebar: {
      addStatusBadge: ({ id, title, component: view }: SidebarStatusBadge) => {
        const copy: SidebarStatusBadge = { id, title, component: component(view) };
        collect(registry.sidebarBadges, named(registry.sidebarBadges, copy));
      },
    },
    composer: {
      addControl: (control: ComponentType<ChatProps>) => collect(registry.controls, component(control)),
      addAttachmentSource: (source: AttachmentSource) => {
        const { id, title } = source;
        const copy = {
          id,
          title,
          search: (query: string) => source.search(query),
          read: (item: string) => source.read(item),
        };
        collect(registry.sources, named(registry.sources, copy));
      },
    },
    commands: {
      add: (command: Command) => {
        const { id, title, shortcut, screen } = command;
        if (shortcut !== undefined && typeof shortcut !== "string") {
          throw new Error(`The shortcut of ${id} must be written as text`);
        }
        const copy = {
          id,
          title,
          ...(shortcut === undefined ? {} : { shortcut }),
          ...(screen === undefined ? {} : { screen }),
          run: () => command.run(),
        };
        collect(registry.commands, named(registry.commands, copy));
      },
    },
    request: <Output,>(name: string, input?: unknown) =>
      (deps.isLive()
        ? deps.request(name, input)
        : Promise.reject(new Error(`${deps.pluginName} was turned off`))) as Promise<Output>,
    subscribe: deps.subscribe,
    useRequest: deps.useRequest,
    openScreen: (screenId: string) => {
      if (deps.isLive()) deps.onAction({ action: "openScreen", screenId });
    },
    openChat: (agentId: string) => {
      if (deps.isLive()) deps.onAction({ action: "openChat", agentId });
    },
    openUrl,
    toast: (text: string) => {
      if (deps.isLive()) deps.onAction({ action: "toast", text: String(text) });
    },
  });

  const manifest = (): PluginManifestSnapshot => ({
    screens: registry.screens.map(({ id, title, sidebar }) => ({
      id,
      title,
      ...(sidebar === undefined ? {} : { sidebar }),
    })),
    settingsCount: registry.settings.length,
    cardsCount: registry.cards.length,
    controlsCount: registry.controls.length,
    sources: registry.sources.map(({ id, title }) => ({ id, title })),
    commands: registry.commands.map(({ id, title, shortcut, screen }) => ({
      id,
      title,
      ...(shortcut === undefined ? {} : { shortcut }),
      ...(screen === undefined ? {} : { screen }),
    })),
    workbenchTabs: registry.workbenchTabs.map(({ id, title }) => ({ id, title })),
    overlays: registry.overlays.map(({ id, title, defaultCollapsed }) => ({
      id,
      title,
      ...(defaultCollapsed === undefined ? {} : { defaultCollapsed }),
    })),
    toolRenderers: registry.toolRenderers.map(({ id, title, toolNames }) => ({ id, title, toolNames })),
    sidebarBadges: registry.sidebarBadges.map(({ id, title }) => ({ id, title })),
  });

  return {
    app,
    registry,
    manifest,
    close: () => {
      open.value = false;
    },
  };
}
