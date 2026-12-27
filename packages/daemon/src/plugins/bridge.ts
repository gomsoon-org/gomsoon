/**
 * What a plugin's `gomsoon` calls do in the daemon. Arguments come from plugin code, so each is
 * checked here; nothing a plugin sends reaches the rest of the daemon unchecked.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  accessModesFor,
  CHAT_PROVIDER_IDS,
  type ChatSessionProvider,
  defaultMode,
  offeredModeDetails,
  PermissionModeSchema,
  supportedMode,
  type ChatSessionState,
  type DaemonConfig,
  type PermissionRequest,
  type Schedule,
  type ScheduleRun,
} from "@gomsoon/protocol";
import type { ChatRuntimeEvent, ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { PluginMessageResult } from "../notifications/center.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import type { PluginDataStore } from "./data-store.js";

export const NOTIFY_TITLE_CHARS = 160;
export const NOTIFY_BODY_CHARS = 500;
const DEDUPE_MS = 60_000;
const BURST = 10;
const REFILL_MS = 6_000;

const PROVIDER_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
};

export interface PluginBridgeDeps {
  chat: Pick<
    ChatRuntimeManager,
    "listSessionSummaries" | "peekSession" | "isArchived" | "createSession" | "sendTurn" | "addPluginNote"
  >;
  workspaces: Pick<SessionImportService, "listWorkspaces" | "getWorkspace" | "createWorkspace">;
  providers: Pick<ProviderRegistry, "discoverAll">;
  data: PluginDataStore;
  /** The name shown beside what a plugin leaves in a chat. */
  pluginName: (pluginId: string) => string;
  getConfig: () => DaemonConfig;
  notify: (message: { title: string; body: string; agentId?: string }) => Promise<PluginMessageResult>;
  now?: () => number;
}

const NameArgs = z.object({ name: z.string() });
const NoteArgs = z.object({
  agentId: z.string().min(1),
  text: z.string().trim().min(1, "text is empty"),
  key: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/, "key may hold letters, digits, _ . : -").optional(),
});
const StartAgentArgs = z
  .object({
    workspaceId: z.string().min(1).optional(),
    directory: z.string().min(1).optional(),
    prompt: z.string().trim().min(1, "prompt is empty"),
    title: z.string().trim().min(1).max(160).optional(),
    provider: z.enum(CHAT_PROVIDER_IDS as [ChatSessionProvider, ...ChatSessionProvider[]]).default("claude"),
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).optional(),
    mode: z.enum(PermissionModeSchema.options).optional(),
  })
  .refine((input) => Boolean(input.workspaceId) !== Boolean(input.directory), {
    message: "Give workspaceId or directory, not both",
  });
const AddWorkspaceArgs = z.object({
  directory: z.string().min(1),
  name: z.string().trim().min(1).max(140).optional(),
});
const NotifyArgs = z.object({
  title: z.string().trim().min(1, "title is empty"),
  body: z.string(),
  key: z.string().min(1).max(200).optional(),
  agentId: z.string().min(1).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  throw new Error(`${where}${issue?.message ?? "Invalid arguments"}`);
}

/** Cut to `max` characters, without leaving half of a character behind. */
function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : text;
}

export function agentView(state: ChatSessionState) {
  return {
    id: state.sessionId,
    title: state.title,
    provider: state.provider,
    model: state.model ?? null,
    mode: state.mode,
    status: state.status,
    workspaceId: state.workspaceId,
    directory: state.cwd,
    updatedAt: state.updatedAt,
    pendingPermissions: state.pendingPermissions
      .filter((permission) => permission.status === "pending")
      .map(permissionView),
  };
}

function permissionView(permission: PermissionRequest) {
  return {
    id: permission.id,
    tool: permission.toolName,
    summary: permission.summary ?? null,
    command: permission.command ?? null,
    input: permission.input ?? null,
  };
}

export class PluginBridge {
  private readonly sentKeys = new Map<string, number>();
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly deps: PluginBridgeDeps) {}

  /** Serves one call from the plugin `pluginId`. */
  async handle(pluginId: string, method: string, args: unknown): Promise<unknown> {
    const { deps } = this;
    switch (method) {
      case "storage.get":
        return deps.data.read(pluginId, parse(NameArgs, args).name);
      case "storage.set": {
        const { name } = parse(NameArgs, args);
        const value = (args as { value?: unknown }).value;
        if (value === undefined) throw new Error("A saved value must be JSON");
        await deps.data.write(pluginId, name, value);
        return null;
      }
      case "storage.delete":
        await deps.data.remove(pluginId, parse(NameArgs, args).name);
        return null;
      case "agents.list":
        return deps.chat
          .listSessionSummaries()
          .filter((state) => !deps.chat.isArchived(state.sessionId))
          .map(agentView);
      case "agents.start":
        return this.startAgent(parse(StartAgentArgs, args));
      case "agents.note": {
        const { agentId, text, key } = parse(NoteArgs, args);
        await deps.chat.addPluginNote(agentId, { id: pluginId, name: deps.pluginName(pluginId) }, { text, key });
        return null;
      }
      case "workspaces.list":
        return deps.workspaces.listWorkspaces().map(workspaceView);
      case "workspaces.add": {
        const input = parse(AddWorkspaceArgs, args);
        if (!path.isAbsolute(input.directory)) throw new Error("directory must be an absolute path");
        const { workspace } = await deps.workspaces.createWorkspace({ cwd: input.directory, name: input.name });
        return workspaceView(workspace);
      }
      case "providers.list": {
        const catalogs = await deps.providers.discoverAll({
          timeoutMs: deps.getConfig().catalogRefreshTimeoutMs,
        });
        return catalogs.map((catalog) => ({
          id: catalog.provider,
          name: PROVIDER_NAMES[catalog.provider] ?? catalog.provider,
          available: catalog.available && catalog.enabled,
          modes: accessModesFor(catalog.provider),
          modeDetails: offeredModeDetails(catalog.provider),
          defaultMode: defaultMode(catalog.provider),
          models: catalog.models.map((model) => ({
            id: model.id,
            name: model.label,
            efforts: model.reasoningLevels,
          })),
        }));
      }
      case "notify":
        return this.notify(pluginId, parse(NotifyArgs, args));
      default:
        throw new Error(`Unknown call: ${method}`);
    }
  }

  /** Forgets what a removed plugin sent. */
  forget(pluginId: string): void {
    this.buckets.delete(pluginId);
    for (const key of this.sentKeys.keys()) {
      if (key.startsWith(`${pluginId}\0`)) this.sentKeys.delete(key);
    }
  }

  private async startAgent(input: z.output<typeof StartAgentArgs>) {
    const { chat, workspaces, getConfig } = this.deps;
    if (getConfig().providers?.[input.provider]?.enabled === false) {
      throw new Error(`${input.provider} is turned off in Gomsoon`);
    }
    let workspaceId = input.workspaceId;
    if (workspaceId) {
      const found = workspaces.getWorkspace(workspaceId);
      if (!found || found.archivedAt) throw new Error(`Workspace not found: ${workspaceId}`);
    } else {
      if (!path.isAbsolute(input.directory!)) throw new Error("directory must be an absolute path");
      workspaceId = (await workspaces.createWorkspace({ cwd: input.directory! })).workspace.id;
    }
    let mode = supportedMode(input.provider, input.mode ?? defaultMode(input.provider));
    if (input.provider === "claude" && mode === "review" && input.model) {
      const catalogs = await this.deps.providers.discoverAll({
        timeoutMs: getConfig().catalogRefreshTimeoutMs,
      });
      const claude = catalogs.find((catalog) => catalog.provider === "claude");
      const matched = claude?.models.find(
        (model) => model.id === input.model || model.aliases?.includes(input.model!),
      );
      if (matched?.supportsAutoMode === false) mode = "ask";
    }
    const state = await chat.createSession({
      workspaceId,
      provider: input.provider,
      title: input.title,
      model: input.model,
      mode,
    });
    // Gemini CLI has no effort setting, and Antigravity names the effort in the model ID.
    const effort =
      state.provider === "gemini" || (state.provider === "antigravity" && !state.model)
        ? undefined
        : input.effort;
    const { session } = await chat.sendTurn(state.sessionId, {
      prompt: input.prompt,
      mode,
      reasoningEffort: effort,
      clientRequestId: `plugin-${randomUUID()}`,
    });
    return agentView(session);
  }

  private async notify(pluginId: string, input: z.output<typeof NotifyArgs>) {
    const now = (this.deps.now ?? Date.now)();
    for (const [key, at] of this.sentKeys) if (now - at >= DEDUPE_MS) this.sentKeys.delete(key);
    const keyId = input.key === undefined ? null : `${pluginId}\0${input.key}`;
    if (keyId && this.sentKeys.has(keyId)) return { status: "deduplicated" };
    const bucket = this.buckets.get(pluginId) ?? { tokens: BURST, at: now };
    const refilled = Math.floor((now - bucket.at) / REFILL_MS);
    if (refilled > 0) {
      bucket.tokens = Math.min(BURST, bucket.tokens + refilled);
      bucket.at = bucket.tokens === BURST ? now : bucket.at + refilled * REFILL_MS;
    }
    this.buckets.set(pluginId, bucket);
    if (bucket.tokens < 1) return { status: "rate_limited" };
    bucket.tokens -= 1;
    if (keyId) this.sentKeys.set(keyId, now);
    const result = await this.deps.notify({
      title: cut(input.title, NOTIFY_TITLE_CHARS),
      body: cut(input.body, NOTIFY_BODY_CHARS),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    });
    if (result.status === "not_sent" && keyId) this.sentKeys.delete(keyId);
    return result;
  }
}

function workspaceView(workspace: { id: string; name: string; cwd: string }) {
  return { id: workspace.id, name: workspace.name, directory: workspace.cwd };
}

/** The plugin events a chat event stands for. */
export function eventsForChat(
  event: ChatRuntimeEvent,
  peek: (sessionId: string) => ChatSessionState | null,
): Array<{ name: string; payload: unknown }> {
  const agentOf = (sessionId: string) => {
    const state = peek(sessionId);
    return state ? agentView(state) : null;
  };
  switch (event.type) {
    case "chat_turn_finished": {
      const agent = agentOf(event.sessionId);
      if (!agent) return [];
      const payload = { agent, outcome: event.status, error: event.error ?? null };
      return [{ name: "agent.turn.finished", payload }];
    }
    case "chat_permission_requested": {
      const agent = agentOf(event.permission.sessionId);
      if (!agent) return [];
      const payload = { agent, permission: permissionView(event.permission) };
      return [{ name: "agent.permission.requested", payload }];
    }
    case "chat_permission_resolved": {
      const agent = agentOf(event.sessionId);
      if (!agent) return [];
      const payload = { agent, permissionId: event.permissionId, decision: event.decision };
      return [{ name: "agent.permission.resolved", payload }];
    }
    default:
      return [];
  }
}

export function eventForRun(schedule: Schedule, run: ScheduleRun): { name: string; payload: unknown } {
  return {
    name: "schedule.run.finished",
    payload: {
      scheduleId: schedule.id,
      name: schedule.name ?? null,
      outcome: run.status === "failed" ? "failed" : "succeeded",
      agentId: run.sessionId,
      error: run.error,
    },
  };
}
