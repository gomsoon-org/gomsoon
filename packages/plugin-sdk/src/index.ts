/**
 * The contract between a plugin and Gomsoon. A plugin imports only types from here; Gomsoon hands
 * the object described by `Gomsoon` to the plugin's entry when it starts.
 */
import type { z } from "zod";

/** The version of this contract. A new method raises the minor version. */
export type SdkVersion = "0.4.0";

/**
 * `edits` changes files without asking, `review` leaves decisions to the provider's own reviewer,
 * `auto` never asks, and `full` is Codex without its sandbox.
 */
export type AccessMode = "plan" | "ask" | "edits" | "review" | "auto" | "full";
/** Stable ID from providers.list(), including host registrations. */
export type Provider = string;
export type AgentStatus =
  | "idle"
  | "running"
  | "waiting_permission"
  | "waiting_for_quota"
  | "error";

/** What the entry file of a plugin exports by default. */
export type PluginEntry = (gomsoon: Gomsoon) => void | Cleanup | Promise<void | Cleanup>;

/** Runs when the plugin is turned off, reloaded or removed. It has two seconds. */
export type Cleanup = () => void | Promise<void>;

export interface Gomsoon {
  readonly plugin: {
    readonly id: string;
    /** The folder the plugin's files are in. */
    readonly directory: string;
  };
  tools: {
    /** Gives agents a tool. Add tools while the entry runs; later calls are refused. */
    add<Input extends z.ZodType>(tool: PluginTool<Input>): void;
  };
  requests: {
    /** Answers a request from the plugin's own screen. */
    handle(name: string, handler: (input: unknown) => unknown): void;
  };
  /** Tells the plugin's own screen that something happened. */
  publish(name: string, payload?: unknown): void;
  /** Returns a function that stops listening. */
  on<Name extends keyof PluginEvents>(
    event: Name,
    listener: (payload: PluginEvents[Name]) => void | Promise<void>,
  ): () => void;
  /**
   * Timeout-guarded intercept hooks executed in plugin install order.
   * A stalled or failing hook never hangs a chat turn.
   */
  hooks: {
    /**
     * Runs before a user prompt is sent to the provider. May modify the prompt text or block
     * sending with a reason. Fails open on timeout or error.
     */
    beforePromptSend(handler: BeforePromptSendHook): () => void;
    /**
     * Runs before a tool permission request is shown to the user. May deny the request or attach
     * a warning note; auto-approval is not permitted. Fails safe (falls back to asking the user)
     * on timeout or error.
     */
    beforePermissionPrompt(handler: BeforePermissionPromptHook): () => void;
    /**
     * Runs before a tool call is displayed in the chat timeline. May adjust display metadata
     * (title, summary, badge, collapsed, hidden). Fails open on timeout or error.
     */
    beforeToolDisplay(handler: BeforeToolDisplayHook): () => void;
  };
  /** Named JSON documents kept for this plugin until it is removed. */
  storage: {
    get<Value = unknown>(name: string): Promise<Value | undefined>;
    set(name: string, value: unknown): Promise<void>;
    delete(name: string): Promise<void>;
  };
  agents: {
    /** The chats that are not archived, newest first. */
    list(): Promise<Agent[]>;
    start(input: StartAgent): Promise<Agent>;
    /**
     * Keeps one line in a chat, such as what the user chose. The user sees it under the plugin's
     * name; the model never does. The same `key` replaces the plugin's earlier line. Cut at 500
     * characters.
     */
    note(agentId: string, note: { text: string; key?: string }): Promise<void>;
  };
  workspaces: {
    list(): Promise<Workspace[]>;
    /** Adds a folder as a workspace, or returns the one that already uses it. */
    add(input: { directory: string; name?: string }): Promise<Workspace>;
  };
  providers: {
    add(provider: CodingProvider): void;
    list(): Promise<ProviderInfo[]>;
  };
  /** Shows the user a notification. */
  notify(notification: PluginNotification): Promise<NotifyResult>;
}

export interface PluginTool<Input extends z.ZodType> {
  /** Lower case letters, digits and underscores, unique among all tools. */
  name: string;
  description: string;
  /** A `z.object` describing the arguments. */
  input: Input;
  /**
   * `read` tools only report. `write` tools need approval in ask and edits mode, in every Codex
   * mode but full, and in Antigravity's review mode.
   * Agents in plan mode cannot call `write` tools. Defaults to `write`.
   */
  access?: "read" | "write";
  /** Returns text, or a value that is sent to the agent as JSON. A thrown error reaches it too. */
  run(input: z.output<Input>, call: ToolCall): unknown;
}

export interface ToolCall {
  /** The agent that is calling. */
  agent: Pick<Agent, "id" | "workspaceId" | "directory" | "provider" | "title">;
  /** Aborted when the plugin stops before the call ends. */
  signal: AbortSignal;
}

export interface Agent {
  id: string;
  title: string;
  provider: Provider;
  model: string | null;
  mode: AccessMode;
  status: AgentStatus;
  workspaceId: string;
  directory: string;
  updatedAt: string;
  pendingPermissions: PendingPermission[];
}

export interface PendingPermission {
  id: string;
  tool: string;
  summary: string | null;
  command: string | null;
  /** The tool's arguments as the provider reported them, often JSON. */
  input: string | null;
}

export interface StartAgent {
  /** One of the two. A folder that is not a workspace yet is added as one. */
  workspaceId?: string;
  directory?: string;
  prompt: string;
  title?: string;
  /** Defaults to `claude`. */
  provider?: Provider;
  model?: string;
  effort?: string;
  /** Defaults to the one the provider starts in. A provider without the mode uses the closest that allows no more. */
  mode?: AccessMode;
}

export interface Workspace {
  id: string;
  name: string;
  directory: string;
}

export interface AccessModeInfo {
  id: AccessMode;
  /** The provider CLI's own label for this mode. */
  name: string;
  /** A short description of what the mode allows. */
  detail: string;
  /** Whether nothing holds the agent back: no questions, no reviewer and no sandbox. */
  unrestricted: boolean;
}

export interface CodingTurn {
  sessionId: string;
  directory: string;
  prompt: string;
  model?: string;
  signal: AbortSignal;
  write(text: string): void;
  requestPermission(tool: string, input: Record<string, unknown>): Promise<boolean>;
}

export interface CodingProvider {
  version: 1;
  id: string;
  capabilities: { stream: true; permission: true; cancel: true };
  models?: { id: string; label: string }[];
  run(turn: CodingTurn): Promise<void>;
}

export interface ProviderInfo {
  id: Provider;
  name: string;
  available: boolean;
  /** Every access mode the provider accepts, from most to least permissive. */
  modes: AccessMode[];
  /** The modes the provider offers for new chats, from least to most permissive, with labels and risk flags. */
  modeDetails?: AccessModeInfo[];
  /** The mode a new chat starts in for this provider. */
  defaultMode?: AccessMode;
  models: Array<{ id: string; name: string; efforts: string[] }>;
}

export interface PluginNotification {
  /** Cut at 160 characters. */
  title: string;
  /** Cut at 500 characters. */
  body: string;
  /** A notification with the same key as one sent in the last minute is dropped. */
  key?: string;
  /** Picking the notification opens this agent's chat. */
  agentId?: string;
}

export type NotifyResult =
  | { status: "sent" }
  | { status: "deduplicated" }
  | { status: "rate_limited" }
  | { status: "suppressed"; reason: "on_screen" | "turned_off" }
  | { status: "not_sent"; reason: string };

export interface PluginEvents {
  "agent.turn.finished": {
    agent: Agent;
    outcome: "completed" | "cancelled" | "error";
    error: string | null;
  };
  "agent.permission.requested": { agent: Agent; permission: PendingPermission };
  "agent.permission.resolved": {
    agent: Agent;
    permissionId: string;
    decision: "allow_once" | "allow_session" | "deny";
  };
  "schedule.run.finished": {
    scheduleId: string;
    name: string | null;
    outcome: "succeeded" | "failed";
    agentId: string | null;
    error: string | null;
  };
}

export type InterceptAgent = Pick<Agent, "id" | "workspaceId" | "directory" | "provider" | "title" | "mode">;

export interface BeforePromptSendContext {
  agent: InterceptAgent;
  prompt: string;
  attachmentCount: number;
}

export interface BeforePromptSendResult {
  /** Replaces the prompt text sent to the provider. */
  prompt?: string;
  /** Cancels sending the turn when true. */
  block?: boolean;
  /** Shown to the user when `block` is true. */
  reason?: string;
}

export type BeforePromptSendHook = (
  context: BeforePromptSendContext,
  signal: AbortSignal,
) => BeforePromptSendResult | void | Promise<BeforePromptSendResult | void>;

export interface BeforePermissionPromptContext {
  agent: InterceptAgent;
  permission: PendingPermission;
}

export interface BeforePermissionPromptResult {
  /** Automatically denies the permission request. Auto-approval is never allowed. */
  action?: "deny";
  /** Reason recorded when denying the request. */
  reason?: string;
  /** Warning or context note displayed on the permission prompt card (max 500 chars). */
  note?: string;
}

export type BeforePermissionPromptHook = (
  context: BeforePermissionPromptContext,
  signal: AbortSignal,
) => BeforePermissionPromptResult | void | Promise<BeforePermissionPromptResult | void>;

export interface ToolDisplayInfo {
  id: string;
  name: string;
  kind?: string;
  status: string;
  summary: string;
  title?: string;
  badge?: string;
  collapsed?: boolean;
  hidden?: boolean;
}

export interface BeforeToolDisplayContext {
  agent: InterceptAgent;
  toolCall: ToolDisplayInfo;
}

export interface BeforeToolDisplayResult {
  title?: string;
  summary?: string;
  badge?: string;
  collapsed?: boolean;
  hidden?: boolean;
}

export type BeforeToolDisplayHook = (
  context: BeforeToolDisplayContext,
  signal: AbortSignal,
) => BeforeToolDisplayResult | void | Promise<BeforeToolDisplayResult | void>;
