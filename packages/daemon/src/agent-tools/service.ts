/**
 * Wires the agent tools into the daemon: one token per running turn, the MCP endpoint, and the
 * messages that tell an agent about the agents it is waiting for.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { resolveSandboxMode, type ImportedSessionRecord } from "@gomsoon/protocol";
import type { ChatRuntimeEvent, ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { AgentToolsConnection } from "./launch.js";
import { createMcpEndpoint } from "./mcp-endpoint.js";
import { AgentNotifications, type NotificationPort } from "./notifications.js";
import { AgentToolRegistry, type ToolCaller } from "./registry.js";
import { builtInTools, type AgentToolDeps } from "./tools.js";

export type AgentToolsOptions = Omit<
  AgentToolDeps,
  "chat" | "notifications" | "revoke" | "worktrees"
> & {
  homeDir: string;
  /** Loopback address of the endpoint, or null when the daemon cannot be reached that way. */
  getUrl: () => string | null;
  /** Dedicated MCP-only loopback URL used by sandboxed turns (rejects unsandboxed tokens). */
  getSandboxedUrl?: () => string | null;
  serverVersion: string;
};

export class AgentToolsService {
  readonly registry: AgentToolRegistry;
  private readonly tokens = new Map<string, ToolCaller>();
  private chat?: ChatRuntimeManager;
  private notifications?: AgentNotifications;
  private endpoint?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  private sandboxEndpoint?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  private closing = false;
  /** Chats the user is archiving right now, which must not be sent anything meanwhile. */
  private readonly archiving = new Set<string>();

  constructor(private readonly options: AgentToolsOptions) {
    this.registry = new AgentToolRegistry({
      approve: async (context, tool, args, preview) => {
        const denyInfo: { reason?: string } = {};
        const decision = await this.chat!.requestToolPermission(context.callerSessionId, {
          toolName: tool.name,
          summary: preview.summary ?? `Allow ${tool.name}`,
          command: preview.command,
          cwd: preview.cwd,
          input: JSON.stringify(preview.details ?? args),
          // "Allow for this session" covers the same arguments on the same state only.
          rawInput: preview.seen === undefined ? args : { args, seen: preview.seen },
          denyInfo,
        });
        return {
          allowed: decision !== "deny",
          ...(denyInfo.reason ? { reason: denyInfo.reason } : {}),
        };
      },
    });
  }

  /** The chat runtime asks this service for tokens, so it is created first and attached here. */
  async attach(chat: ChatRuntimeManager, worktrees: AgentToolDeps["worktrees"]): Promise<void> {
    this.chat = chat;
    const port: NotificationPort = {
      describe: (sessionId) => {
        const state = chat.peekSession(sessionId);
        if (!state) return null;
        const reply = state.messages.findLast((m) => m.role === "assistant");
        return {
          title: state.title,
          provider: state.provider,
          model: state.model,
          lastReply: reply?.text ?? "",
          archived: this.archiving.has(sessionId) || chat.isArchived(sessionId),
          pendingPermissionIds: state.pendingPermissions.map((p) => p.id),
          startedTurnIds: new Set(
            state.messages
              .filter((m) => m.role === "user")
              .map((m) => m.id.replace(/^msg-/, "turn-")),
          ),
        };
      },
      isBusy: (sessionId) => chat.isBusy(sessionId),
      deliver: async (sessionId, message) => {
        // Kept for later.
        if (this.closing || !this.enabled()) throw new Error("Agent messages cannot be sent now");
        await chat.sendTurn(sessionId, {
          ...message,
          reasoningEffort: chat.peekSession(sessionId)?.reasoningEffort,
        });
      },
    };
    this.notifications = await AgentNotifications.load(
      join(this.options.homeDir, "agent-tools.json"),
      port,
    );
    for (const tool of builtInTools({
      ...this.options,
      chat,
      worktrees,
      notifications: this.notifications,
      revoke: (sessionId) => this.revoke(sessionId),
    })) {
      this.registry.register(tool);
    }
    this.endpoint = createMcpEndpoint({
      registry: this.registry,
      authenticate: (token) => this.authenticate(token),
      serverVersion: this.options.serverVersion,
    });
    this.sandboxEndpoint = createMcpEndpoint({
      registry: this.registry,
      authenticate: (token) => {
        const caller = this.authenticate(token);
        if (!caller || !this.isSandboxedSession(caller.callerSessionId)) return null;
        return caller;
      },
      serverVersion: this.options.serverVersion,
    });
  }

  private isSandboxedSession(sessionId: string): boolean {
    const state = this.chat?.peekSession(sessionId);
    if (!state) return false;
    const ws = this.options.workspaces.getWorkspace(state.workspaceId);
    return resolveSandboxMode(state.sandboxMode, ws?.sandboxMode) === "workspace-write";
  }

  private enabled(): boolean {
    return this.options.getConfig().agentTools?.enabled !== false;
  }

  /** A token for one turn. It carries the provider and access mode of that turn. */
  open(context: ToolCaller): AgentToolsConnection | null {
    const sandboxed = this.isSandboxedSession(context.callerSessionId);
    const url = (sandboxed ? this.options.getSandboxedUrl?.() : null) ?? this.options.getUrl();
    if (!url || this.closing || !this.enabled()) return null;
    const token = randomBytes(32).toString("base64url");
    const connection: AgentToolsConnection = {
      url, token, readTools: this.registry.readTools(), close: () => void this.tokens.delete(token),
    };
    this.tokens.set(token, {
      ...context,
      requestSelfArchive: () => {
        connection.archiveAfterReply = (revision) => this.archiveChat(context.callerSessionId, revision);
      },
    });
    return connection;
  }

  private authenticate(token: string): ToolCaller | null {
    const context = this.tokens.get(token);
    if (!context || !this.enabled()) return null;
    return this.chat?.isArchived(context.callerSessionId) ? null : context;
  }

  /** Whether the chat still waits to hear from agents it started. */
  isAwaiting(sessionId: string): boolean {
    // With the tools off nothing is delivered, so there is nothing to wait for.
    return this.enabled() && (this.notifications?.isAwaiting(sessionId) ?? false);
  }

  /** Whether another chat is still waiting for this chat to finish or reply. */
  isWatched(sessionId: string): boolean {
    return this.enabled() && (this.notifications?.isWatched(sessionId) ?? false);
  }

  /** Ends what a chat still waits to hear from agents it started. */
  async stopWaiting(sessionId: string): Promise<void> {
    await this.notifications?.stop(sessionId);
  }

  /** Removes a chat the daemon is done with from the lists, as the archive tool does. */
  async archiveChat(sessionId: string, revision?: number): Promise<void> {
    return this.changeArchive(sessionId, () => this.archiveLive(sessionId, revision));
  }

  private async changeArchive<T>(id: string, change: () => Promise<T>): Promise<T> {
    if (this.archiving.has(id)) throw new Error("Archive in progress");
    this.archiving.add(id);
    try {
      return await change();
    } finally {
      this.archiving.delete(id);
    }
  }

  private async archiveLive(sessionId: string, revision?: number): Promise<void> {
    const wasArchived = this.chat!.isArchived(sessionId);
    if (revision === undefined) {
      this.revoke(sessionId);
      await this.chat!.archiveSession(sessionId);
    } else {
      await this.chat!.archiveSession(sessionId, { revision, revoke: () => this.revoke(sessionId) });
    }
    let imported = false;
    try {
      imported = !!await this.options.workspaces.archiveSession(sessionId);
      await this.notifications?.archived(sessionId);
    } catch (error) {
      if (!wasArchived) {
        if (imported) await this.options.workspaces.unarchiveSession(sessionId);
        await this.chat!.unarchiveSession(sessionId);
      }
      throw error;
    }
    void this.flush();
  }

  async chatDeleted(sessionId: string): Promise<void> {
    this.revoke(sessionId);
    await this.notifications?.archived(sessionId);
    void this.flush();
  }

  private revoke(sessionId: string): void {
    for (const [token, context] of this.tokens) {
      if (context.callerSessionId === sessionId) this.tokens.delete(token);
    }
  }

  /** The user archives or restores an imported chat, which the chat runtime has to follow. */
  async setImportedArchived(
    sessionId: string,
    archived: boolean,
  ): Promise<ImportedSessionRecord | null> {
    return this.changeArchive(sessionId, () => this.changeImported(sessionId, archived));
  }

  private async changeImported(sessionId: string, archived: boolean): Promise<ImportedSessionRecord | null> {
    const chat = this.chat!;
    if (!archived) {
      const restored = await this.options.workspaces.unarchiveSession(sessionId);
      if (restored) await chat.unarchiveSession(sessionId);
      return restored;
    }
    const release = chat.beginArchive(sessionId);
    try {
      // Cancel any running turn before archiving so an agent cannot keep running out of sight.
      await chat.stopForArchive(sessionId);
      const record = await this.options.workspaces.archiveSession(sessionId);
      if (record) {
        try {
          // Also a turn that started before the archive was saved.
          await chat.stopForArchive(sessionId);
          await this.notifications?.archived(sessionId);
        } catch (error) {
          await this.options.workspaces.unarchiveSession(sessionId);
          throw error;
        }
        this.options.terminals.closeChat(sessionId);
        this.revoke(sessionId);
        void this.flush();
      }
      return record;
    } finally {
      release();
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.endpoint) {
      res.writeHead(503).end();
      return;
    }
    await this.endpoint(req, res);
  }

  async handleSandboxed(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.sandboxEndpoint) {
      res.writeHead(503).end();
      return;
    }
    await this.sandboxEndpoint(req, res);
  }

  onChatEvent(event: ChatRuntimeEvent): void {
    const notifications = this.notifications;
    // Turns stopped by a shutdown stay watched, and the next start reports the interruption.
    if (!notifications || this.closing) return;
    let work: Promise<void> | undefined;
    if (event.type === "chat_turn_finished") {
      work = notifications.turnFinished(event.sessionId, event.turnId, event.status, event.error);
    } else if (event.type === "chat_permission_requested") {
      const { sessionId, id, toolName, summary, command } = event.permission;
      work = notifications.permissionRequested(sessionId, {
        id, toolName, summary, command, userOnly: Boolean(event.permission.confirmation),
      });
    } else if (event.type === "chat_session_updated" && !event.session.activeTurnId) {
      work = Promise.resolve();
    }
    // The runtime frees the chat right after this event, so send on the next tick.
    void work
      ?.then(() => new Promise((resolve) => setImmediate(resolve)))
      .then(() => (this.closing ? undefined : notifications.flush()))
      .catch((err) => console.error("Could not deliver an agent notification:", err));
  }

  /** Reports the turns that a restart cut off and sends what was still waiting. */
  async start(): Promise<void> {
    await this.notifications?.reconcile();
  }

  /** Messages kept while the tools were off can go out once they are on again. */
  async flush(): Promise<void> {
    if (this.closing) return;
    await this.notifications
      ?.flush()
      .catch((err) => console.error("Could not deliver an agent notification:", err));
  }

  /** Call before the chat runtime stops its turns. */
  beginClose(): void {
    this.closing = true;
    this.tokens.clear();
  }

  async settle(): Promise<void> {
    await this.notifications?.settle();
  }
}
