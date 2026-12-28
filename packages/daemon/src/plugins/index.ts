import { ownsPrivateWorkspace } from "../chat/private-folder.js";
/** Plugins, wired into the daemon. */
import path from "node:path";
import type { DaemonConfig, Schedule, ScheduleRun } from "@gomsoon/protocol";
import type { AgentToolRegistry } from "../agent-tools/registry.js";
import type { ChatRuntimeEvent, ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { NotificationCenter } from "../notifications/center.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import { PluginBridge, eventForRun, eventsForChat } from "./bridge.js";
import { createPluginDataStore } from "./data-store.js";
import { PluginManager } from "./manager.js";
import type { PluginTiming } from "./process.js";
import { handlePluginApi } from "./routes.js";

export interface PluginsOptions {
  homeDir: string;
  appVersion: string;
  env: NodeJS.ProcessEnv;
  registry: AgentToolRegistry;
  chat: ChatRuntimeManager;
  workspaces: SessionImportService;
  providers: ProviderRegistry;
  notifications: NotificationCenter;
  getConfig: () => DaemonConfig;
  broadcast: (message: Record<string, unknown>) => void;
  beginTool: (folder: string) => () => void;
  timing?: Partial<PluginTiming>;
}

type ApiRequest = Parameters<typeof handlePluginApi> extends [unknown, ...infer Rest] ? Rest : never;

export function createPlugins(options: PluginsOptions) {
  const dir = path.join(options.homeDir, "plugins");
  const data = createPluginDataStore(path.join(dir, "data"));
  const bridge = new PluginBridge({
    chat: options.chat,
    workspaces: options.workspaces,
    providers: options.providers,
    data,
    pluginName: (pluginId): string => manager.get(pluginId).name,
    getConfig: options.getConfig,
    notify: (message) => options.notifications.notifyFromPlugin(message),
  });
  const manager: PluginManager = new PluginManager({
    dir,
    appVersion: options.appVersion,
    registry: options.registry,
    providers: options.providers,
    env: options.env,
    agentToolsEnabled: () => options.getConfig().agentTools.enabled,
    beginTool: options.beginTool,
    agentFor: (sessionId) => {
      const state = options.chat.peekSession(sessionId);
      if (!state || state.archivedAt) return null;
      const workspace = options.workspaces.getWorkspace(state.workspaceId);
      if (workspace?.archivedAt || (!workspace && !ownsPrivateWorkspace(state))) return null;
      const { workspaceId, cwd: directory, provider, title } = state;
      return { id: state.sessionId, workspaceId, directory, provider, title };
    },
    onSdk: (pluginId, method, args) => bridge.handle(pluginId, method, args),
    onPublish: (pluginId, name, payload) =>
      options.broadcast({ type: "plugin_event", pluginId, name, payload }),
    onChange: () => options.broadcast({ type: "plugins_updated" }),
    onRemoved: async (pluginId) => {
      bridge.forget(pluginId);
      await data.removeAll(pluginId);
    },
    timing: options.timing,
  });
  // The daemon takes requests before the plugins are read; they wait here until then.
  let markRead!: () => void;
  const read = new Promise<void>((resolve) => (markRead = resolve));
  return {
    manager,
    async handleApi(...[method, pathname, readBody]: ApiRequest) {
      if (pathname === "/api/plugins" || pathname.startsWith("/api/plugins/")) await read;
      return handlePluginApi(manager, method, pathname, readBody);
    },
    onChatEvent(event: ChatRuntimeEvent) {
      for (const { name, payload } of eventsForChat(event, (id) => options.chat.peekSession(id))) {
        manager.emit(name, payload);
      }
    },
    onRunFinished(schedule: Schedule, run: ScheduleRun) {
      const { name, payload } = eventForRun(schedule, run);
      manager.emit(name, payload);
    },
    /** Call once every built-in tool is registered. */
    async start(): Promise<void> {
      try {
        await manager.start();
      } finally {
        markRead();
      }
    },
    close(): Promise<void> {
      markRead();
      return manager.close();
    },
  };
}
