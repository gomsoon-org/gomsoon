import { ownsPrivateWorkspace } from "../chat/private-folder.js";
/** The built-in tools. Later features add their own through `AgentToolRegistry.register`. */
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  PermissionModeSchema,
  UpdateSessionGoalRequestSchema,
  accessModesFor,
  resolveSandboxMode,
  ChatSessionProviderSchema,
  supportedMode,
  type ChatSessionProvider,
  type ChatSessionState,
  type DaemonConfig,
  type PermissionMode,
  type WorkspaceRecord,
  type WorkspaceRemoval,
} from "@gomsoon/protocol";
import {
  ChatAccessChangedError,
  ChatTurnConflictError,
  PermissionNotFoundError,
  type ChatRuntimeManager,
} from "../chat/chat-runtime.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { WorkspaceMismatchError, type SessionImportService } from "../sessions/session-importer.js";
import type { PtyTerminalManager } from "../terminal/pty-manager.js";
import { WorktreeError } from "../worktrees/errors.js";
import {
  WorktreeRequestError,
  type CreatedWorkspace,
  type WorktreeService,
} from "../worktrees/service.js";
import { clip, clipStart, oneLine, tagged, type AgentNotifications } from "./notifications.js";
import {
  AgentToolError,
  exceedsMode,
  type AgentToolDefinition,
  type JsonSchema,
  type ToolContext,
} from "./registry.js";

export interface AgentToolDeps {
  chat: ChatRuntimeManager;
  workspaces: SessionImportService;
  worktrees: WorktreeService;
  providers: ProviderRegistry;
  terminals: PtyTerminalManager;
  notifications: AgentNotifications;
  getConfig: () => DaemonConfig;
  /** Shared projects, which these tools have no part in: they run with the host's own access. */
  sharing?: { shared(folder: string): boolean; blocks(folder: string): boolean };
  /** Ends every token of a chat. */
  revoke: (sessionId: string) => void;
}

const ACCESS_MODES = [
  { id: "full", description: "Codex only: no sandbox, so it uses the network and any file" },
  { id: "auto", description: "Runs tools without asking, except that Codex asks before agent tools make changes" },
  {
    id: "review",
    description:
      "The provider's own reviewer decides in place of the user, except that Codex asks before agent tools make changes",
  },
  {
    id: "edits",
    description:
      "Edits files without asking and asks before other actions. In Codex, works in its folder and asks before it goes outside it",
  },
  { id: "ask", description: "Asks before it changes anything" },
  { id: "plan", description: "Reads and plans, changes nothing" },
];
const KEYS: Record<string, string> = {
  enter: "\r",
  tab: "\t",
  escape: "\u001b",
  backspace: "\u007f",
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  ctrl_c: "\u0003",
  ctrl_d: "\u0004",
};
// Colour, cursor and title sequences, which only make sense on a screen.
const TERMINAL_CODES =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]|\r(?!\n)/g;
const MAX_TEXT_CHARS = 4_000;
const PAGE_CHARS = 16_000;
const CONTROL_NAMES: Record<string, string> = {
  "\r": "enter",
  "\n": "newline",
  "\t": "tab",
  "\u001b": "escape",
  "\u0003": "ctrl_c",
  "\u0004": "ctrl_d",
  "\u007f": "backspace",
};

/** Names the characters that would not show or would reorder a line, and keeps line breaks. */
function visible(typed: string): string {
  return typed
    .replace(/\r\n|[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, (c) => {
      if (c === "\r\n") return " [enter]\n";
      const name = CONTROL_NAMES[c] ?? `0x${c.codePointAt(0)!.toString(16).padStart(2, "0")}`;
      return c === "\r" || c === "\n" ? ` [${name}]\n` : ` [${name}] `;
    })
    .trim();
}
const BUSY =
  "That agent is busy. Cancel it first, or try again later. You get no message when its current task ends unless you started that task.";
const AWAITED =
  "That agent is busy and is waiting for your reply. End your turn with your question or result; it is sent to that agent then. If you are waiting for other agents, only your last reply is sent, after they report, so repeat it then.";

function object(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required };
}

function text(description: string, values?: readonly string[]): JsonSchema {
  return { type: "string", description, ...(values ? { enum: [...values] } : {}) };
}

const AGENT_ID = text("ID of the agent, as returned by create_agent or list_agents");
const WORKSPACE_ID = text("ID of the workspace, as returned by list_workspaces");
const TERMINAL_ID = text("ID of the terminal, as returned by list_terminals");

function listed(w: WorkspaceRecord) {
  return {
    id: w.id,
    name: w.name,
    path: w.cwd,
    ...(w.git ? { branch: w.git.branch, worktree: w.git.linked } : {}),
  };
}

function setupNote(setup: CreatedWorkspace["setup"]) {
  if (setup.status === "running") {
    return { ...setup, note: "The repository's setup commands are running in this terminal" };
  }
  if (setup.status === "needs_approval") {
    return {
      status: setup.status,
      commands: setup.commands,
      note: "Not run: the user has not allowed these setup commands. They can do so in the app",
    };
  }
  return setup;
}

/** A message for the agent rather than a fault in the daemon. */
function asToolError(err: unknown): unknown {
  return err instanceof WorktreeError ||
    err instanceof WorktreeRequestError ||
    err instanceof WorkspaceMismatchError
    ? new AgentToolError(err.message)
    : err;
}

const SHOWN_NAMES = 10;

/** What archiving would delete or stop, with the first names of each. */
function costLines(removal: WorkspaceRemoval): string[] {
  const count = (n: number, what: string, names: string[] = []) => {
    if (n === 0) return [];
    const shown = names.slice(0, SHOWN_NAMES).map((name) => oneLine(visible(name)));
    const rest = names.length > SHOWN_NAMES ? ", …" : "";
    return [`${n} ${what}${shown.length > 0 ? `: ${shown.join(", ")}${rest}` : ""}`];
  };
  return [
    ...(removal.keptReason
      ? [`The folder would be kept: ${clip(oneLine(visible(removal.keptReason)), 500)}`]
      : []),
    ...count(removal.changed.length, "file(s) with uncommitted changes", removal.changed),
    ...count(removal.untracked.length, "untracked file(s)", removal.untracked),
    ...count(removal.commits.count, "commit(s) that are on no remote", removal.commits.subjects),
    ...(removal.operation ? [`An unfinished ${removal.operation}`] : []),
    ...count(removal.submodules.length, "submodule(s), with what only they hold", removal.submodules),
    ...count(removal.repositories.length, "other repositories inside the folder", removal.repositories),
    ...count(removal.runningChats, "running agent(s), which would be stopped"),
    ...count(removal.runningTerminals, "running terminal(s), which would be closed"),
  ];
}

function blockedMessage(removal: WorkspaceRemoval): string {
  return [
    "Archive blocked. Nothing was deleted or archived.",
    ...costLines(removal).map((line) => `- ${line}`),
    "Tell the user. Pass force: true only when they agreed or the work is known to be disposable.",
  ].join("\n");
}

export function builtInTools(deps: AgentToolDeps): AgentToolDefinition[] {
  const { chat, workspaces, worktrees, terminals, notifications } = deps;

  const isShared = (folder: string): boolean => deps.sharing?.shared(folder) ?? false;
  /** A shared project's chats are its members'; their words never reach a personal one. */
  const ownChat = (state: ChatSessionState): ChatSessionState => {
    if (isShared(state.cwd)) {
      throw new AgentToolError("That chat is part of a shared project, which these tools cannot reach");
    }
    return state;
  };
  /** Nothing new is started or changed there with the host's own access. */
  const refuseShared = (folder: string): void => {
    if (deps.sharing?.blocks(folder)) {
      throw new AgentToolError("That folder is part of a shared project, which these tools cannot change");
    }
  };

  const agent = (agentId: unknown): ChatSessionState => {
    const state = chat.peekSession(String(agentId));
    if (!state) throw new AgentToolError(`Agent not found: ${String(agentId)}`);
    return ownChat(state);
  };
  const otherAgent = (agentId: unknown, context: ToolContext): ChatSessionState => {
    const state = agent(agentId);
    if (state.sessionId === context.callerSessionId) {
      throw new AgentToolError("That is your own chat");
    }
    return state;
  };
  const isStartedBy = (agentId: string, callerId: string): boolean => {
    const seen = new Set<string>();
    let current = chat.peekSession(agentId)?.parentSessionId;
    while (current && !seen.has(current)) {
      if (current === callerId) return true;
      seen.add(current);
      current = chat.peekSession(current)?.parentSessionId;
    }
    return false;
  };
  const checkCeiling = (mode: PermissionMode, context: ToolContext): void => {
    if (exceedsMode(mode, context.mode)) {
      throw new AgentToolError(
        `An agent cannot run in ${mode} mode when it is driven from a chat in ${context.mode} mode`,
      );
    }
  };
  const newAgentMode = (args: Record<string, unknown>, context: ToolContext): PermissionMode =>
    supportedMode(
      args["provider"] as ChatSessionProvider,
      (args["mode"] as PermissionMode | undefined) ?? context.mode,
    );
  const workspace = (workspaceId: unknown) => {
    const record = workspaces.getWorkspace(String(workspaceId));
    if (!record || record.archivedAt) {
      throw new AgentToolError(`Workspace not found: ${String(workspaceId)}`);
    }
    return record;
  };
  const ownWorkspaceId = (context: ToolContext) => agent(context.callerSessionId).workspaceId;
  const chosenWorkspace = (args: Record<string, unknown>, context: ToolContext) => {
    const caller = agent(context.callerSessionId);
    const id = args["workspaceId"] ?? caller.workspaceId;
    if (ownsPrivateWorkspace(caller, id)) {
      return { id: caller.workspaceId, cwd: caller.cwd };
    }
    return workspace(id);
  };

  const named = (state: ChatSessionState) => `"${oneLine(state.title)}"`;
  const about = (verb: string) => (args: Record<string, unknown>) => {
    const state = agent(args["agentId"]);
    return { summary: `${verb} agent ${named(state)}`, cwd: state.cwd };
  };

  const summary = (state: ChatSessionState) => ({
    agentId: state.sessionId,
    title: state.title,
    provider: state.provider,
    model: state.model,
    effort: state.reasoningEffort,
    mode: state.mode,
    status: state.status,
    workspaceId: state.workspaceId,
    startedBy: state.parentSessionId,
    updatedAt: state.updatedAt,
  });

  /**
   * Starts a turn in another chat and, unless told otherwise, watches it for the caller. Returns
   * whether the message answered that chat in place of the caller's reply.
   */
  const startTurn = async (
    context: ToolContext,
    target: { sessionId: string; mode: PermissionMode },
    input: { prompt: string; effort?: string; notify: boolean },
  ): Promise<boolean> => {
    const busy = () =>
      new AgentToolError(
        notifications.expectsReplyFrom(target.sessionId, context.callerSessionId) ? AWAITED : BUSY,
      );
    const clientRequestId = `agent-${randomUUID()}`;
    const turnId = `turn-${clientRequestId}`;
    if (input.notify) {
      await notifications.watch({
        watcherId: context.callerSessionId,
        agentId: target.sessionId,
        turnId,
      });
    }
    try {
      // Sending now would cancel the wait, and the task with it.
      if (chat.peekSession(target.sessionId)?.status === "waiting_for_quota") {
        throw busy();
      }
      await chat.sendTurn(
        target.sessionId,
        { prompt: input.prompt, mode: target.mode, reasoningEffort: input.effort, clientRequestId },
        // The caller was checked against this mode; the user may have narrowed it since.
        { noWiderAccess: true },
      );
    } catch (err) {
      await notifications.unwatchTurn(turnId);
      if (err instanceof ChatAccessChangedError) throw new AgentToolError(err.message);
      if (err instanceof ChatTurnConflictError) throw busy();
      throw err;
    }
    return notifications.answered(context.callerSessionId, target.sessionId, turnId);
  };

  const nextStep = (notify: boolean) =>
    notify
      ? "You will get a message when it finishes, fails or needs permission. End your turn; do not poll."
      : "You will not be told when it finishes.";

  const agents: AgentToolDefinition[] = [
    {
      name: "create_agent",
      description:
        "Start a new agent in its own chat with a first task. It can use another provider. It does not see this conversation, so put everything it needs in the prompt. See list_providers for models and efforts.",
      inputSchema: object(
        {
          provider: text("Provider ID from list_providers"),
          prompt: text("The task, with all the context the agent needs"),
          title: text("Short chat title"),
          model: text("Model ID. Leave out for the provider's default"),
          effort: text("Reasoning effort. Leave out for the model's default"),
          mode: text("Access mode, at most your own. Defaults to yours", [...PermissionModeSchema.options]),
          workspaceId: text("Workspace to work in. Defaults to yours"),
          notify: { type: "boolean", description: "Set false if you do not need to hear back" },
        },
        ["provider", "prompt"],
      ),
      check: (args, context) => {
        if (!ChatSessionProviderSchema.safeParse(args["provider"]).success) {
          throw new AgentToolError("Invalid provider ID");
        }
        checkCeiling(newAgentMode(args, context), context);
        if (!String(args["prompt"]).trim()) throw new AgentToolError("'prompt' is empty");
        const provider = args["provider"] as ChatSessionProvider;
        if (deps.getConfig().providers?.[provider]?.enabled === false) {
          throw new AgentToolError(`${provider} is turned off in Gomsoon`);
        }
        refuseShared(chosenWorkspace(args, context).cwd);
        const caller = chat?.peekSession?.(context.callerSessionId);
        const callerWs = caller ? workspaces?.getWorkspace?.(caller.workspaceId) : undefined;
        if (
          caller
          && resolveSandboxMode(caller.sandboxMode, callerWs?.sandboxMode) === "workspace-write"
          && chosenWorkspace(args, context).id !== caller.workspaceId
        ) {
          throw new AgentToolError("Sandboxed agents can only start child agents in their own workspace.");
        }
      },
      preview: (args, context) => ({
        summary: `Start a ${String(args["provider"])} agent in ${newAgentMode(args, context)} mode`,
        command: clip(String(args["prompt"]), MAX_TEXT_CHARS),
        cwd: chosenWorkspace(args, context).cwd,
      }),
      handler: async (args, context) => {
        const notify = args["notify"] !== false;
        const caller = chat.peekSession(context.callerSessionId);
        if (!caller) throw new AgentToolError("Caller session not found");
        const callerWs = workspaces.getWorkspace(caller.workspaceId);
        const callerSandbox = caller.sandboxMode
          ?? (callerWs ? resolveSandboxMode(caller.sandboxMode, callerWs.sandboxMode) : "off");
        const state = await chat.createSession(
          {
            workspaceId: chosenWorkspace(args, context).id,
            provider: args["provider"] as ChatSessionProvider,
            title: (args["title"] as string | undefined)?.trim().slice(0, 160) || undefined,
            model: (args["model"] as string | undefined)?.trim() || undefined,
            mode: newAgentMode(args, context),
            ...(callerSandbox === "workspace-write" ? { sandboxMode: "workspace-write" } : {}),
          },
          { parentSessionId: context.callerSessionId },
        );
        const effort = (args["effort"] as string | undefined)?.trim() || undefined;
        // Gemini CLI has no effort setting, and Antigravity names the effort in the model ID.
        const noEffort =
          state.provider === "gemini"
            ? "gemini takes no reasoning effort, so it was not applied"
            : state.provider === "antigravity" && !state.model
              ? "antigravity applies an effort only with a model, so it was not applied"
              : undefined;
        await startTurn(context, state, {
          prompt: String(args["prompt"]),
          effort: noEffort ? undefined : effort,
          notify,
        });
        return {
          agentId: state.sessionId,
          next: nextStep(notify),
          ...(effort && noEffort ? { warning: noEffort } : {}),
        };
      },
    },
    {
      name: "list_agents",
      description: "List chats with agents, newest first.",
      access: "read",
      inputSchema: object({ workspaceId: WORKSPACE_ID }),
      handler: (args, context) => ({
        yourAgentId: context.callerSessionId,
        agents: chat
          .listSessions()
          .filter((s) => !chat.isArchived(s.sessionId) && !isShared(s.cwd))
          .filter((s) => !args["workspaceId"] || s.workspaceId === args["workspaceId"])
          .slice(0, 50)
          .map(summary),
      }),
    },
    {
      name: "get_agent_status",
      description: "Get one agent's status, last error and pending permission requests.",
      access: "read",
      inputSchema: object({ agentId: AGENT_ID }, ["agentId"]),
      handler: async (args) => {
        const state = await chat.getSession(String(args["agentId"]));
        if (!state) throw new AgentToolError(`Agent not found: ${String(args["agentId"])}`);
        ownChat(state);
        return {
          ...summary(state),
          error: state.error,
          resumeAt: state.quotaWait?.resumeAt,
          pendingPermissions: state.pendingPermissions.filter((p) => !p.confirmation),
        };
      },
    },
    {
      name: "get_agent_activity",
      description:
        "Read an agent's recent messages and the tools it used. A long message shows its end; pass its ID and an offset to read all of it.",
      access: "read",
      inputSchema: object(
        {
          agentId: AGENT_ID,
          limit: { type: "integer", description: "Messages to return (10)" },
          messageId: text("Read this one message in full, in pages"),
          offset: { type: "integer", description: "Character to start the page at (0)" },
        },
        ["agentId"],
      ),
      handler: async (args) => {
        const state = await chat.getSession(String(args["agentId"]));
        if (!state) throw new AgentToolError(`Agent not found: ${String(args["agentId"])}`);
        ownChat(state);
        // A plugin's note is for the person reading the chat, not for an agent.
        const said = state.messages.filter((m) => !m.plugin);
        if (args["messageId"] !== undefined) {
          const message = said.find((m) => m.id === args["messageId"]);
          if (!message) throw new AgentToolError(`Message not found: ${String(args["messageId"])}`);
          const start = Math.max((args["offset"] as number | undefined) ?? 0, 0);
          let end = start + PAGE_CHARS;
          // A page must not end between the two halves of a character.
          if (/[\ud800-\udbff]/.test(message.text.charAt(end - 1))) end -= 1;
          return {
            messageId: message.id,
            length: message.text.length,
            text: message.text.slice(start, end),
            ...(end < message.text.length ? { nextOffset: end } : {}),
          };
        }
        const limit = Math.min(Math.max((args["limit"] as number | undefined) ?? 10, 1), 50);
        return {
          status: state.status,
          messages: said.slice(-limit).map((message) => ({
            id: message.id,
            role: message.role,
            text: clipStart(message.text, MAX_TEXT_CHARS),
            ...(message.toolCalls.length
              ? {
                  tools: message.toolCalls.slice(-30).map((tool) => ({
                    name: tool.name,
                    status: tool.status,
                    summary: clip(tool.summary, 200),
                  })),
                }
              : {}),
          })),
        };
      },
    },
    {
      name: "send_agent_message",
      description: "Send another task or follow-up to an agent that is not busy.",
      inputSchema: object(
        {
          agentId: AGENT_ID,
          prompt: text("The message"),
          notify: { type: "boolean", description: "Set false if you do not need to hear back" },
        },
        ["agentId", "prompt"],
      ),
      check: (args, context) => {
        const state = otherAgent(args["agentId"], context);
        if (chat.isArchived(state.sessionId)) throw new AgentToolError("That agent is archived");
        checkCeiling(state.mode, context);
        const caller = chat?.peekSession?.(context.callerSessionId);
        const callerWs = caller ? workspaces?.getWorkspace?.(caller.workspaceId) : undefined;
        const callerSandbox = caller ? resolveSandboxMode(caller.sandboxMode, callerWs?.sandboxMode) : "off";
        if (callerSandbox === "workspace-write") {
          const targetWs = workspaces?.getWorkspace?.(state.workspaceId);
          const targetSandbox = resolveSandboxMode(state.sandboxMode, targetWs?.sandboxMode);
          if (targetSandbox !== "workspace-write") {
            throw new AgentToolError("Sandboxed agents cannot message unsandboxed agents.");
          }
        }
        if (!String(args["prompt"]).trim()) throw new AgentToolError("'prompt' is empty");
      },
      preview: (args) => {
        const state = agent(args["agentId"]);
        return {
          summary: `Send a message to agent ${named(state)}`,
          command: clip(String(args["prompt"]), MAX_TEXT_CHARS),
          cwd: state.cwd,
        };
      },
      handler: async (args, context) => {
        const state = otherAgent(args["agentId"], context);
        const notify = args["notify"] !== false;
        const sender = agent(context.callerSessionId);
        const asks = notifications.isQuestion(sender.sessionId, state.sessionId);
        const replaced = await startTurn(context, state, {
          prompt: [
            `[Gomsoon] Message from agent ${named(sender)} (${sender.sessionId}). The user did not write it.`,
            ...(notify
              ? [
                  "Your reply at the end of this turn is sent back to that agent. " +
                    (asks
                      ? "If you start or message another agent in this turn, only your last reply is sent, after that agent reports. To answer now, use send_agent_message; that message then counts as your answer."
                      : "If you are still waiting for other agents then, only your last reply is sent, after they report."),
                ]
              : []),
            ...tagged("agent-message", String(args["prompt"])),
          ].join("\n"),
          effort: state.reasoningEffort,
          notify,
        });
        return {
          agentId: state.sessionId,
          next: nextStep(notify),
          ...(replaced
            ? {
                answer:
                  "This message counts as your answer to it, so your reply at the end of this turn will not be sent to it.",
              }
            : {}),
        };
      },
    },
    {
      name: "cancel_agent",
      description: "Stop what an agent is doing now. The chat stays, and agents it started keep running.",
      inputSchema: object({ agentId: AGENT_ID }, ["agentId"]),
      check: (args, context) => void otherAgent(args["agentId"], context),
      preview: about("Stop"),
      handler: async (args, context) => {
        const { sessionId } = otherAgent(args["agentId"], context);
        await notifications.forget(context.callerSessionId, sessionId);
        const cancelled = await chat.cancelTurn(sessionId);
        // An agent between turns may still be waiting for agents of its own.
        const stoppedWaiting = await notifications.stop(sessionId);
        return { cancelled, ...(stoppedWaiting ? { stoppedWaiting } : {}) };
      },
    },
    {
      name: "archive_agent",
      description:
        "Archive a chat. Use yourAgentId from list_agents to archive yourself after your final reply " +
        "if it is saved and the chat is idle, unchanged and outside a handoff. Other agents stop when archived. " +
        "Agents started by the archived chat keep running.",
      inputSchema: object({ agentId: AGENT_ID }, ["agentId"]),
      check: (args) => void agent(args["agentId"]),
      preview: about("Archive"),
      handler: async (args, context) => {
        const { sessionId } = agent(args["agentId"]);
        if (sessionId === context.callerSessionId) {
          if (!context.requestSelfArchive) throw new AgentToolError("No active turn to archive");
          context.requestSelfArchive();
          return { archiveAfterReply: true };
        }
        await notifications.forget(context.callerSessionId, sessionId);
        deps.revoke(sessionId);
        await chat.archiveSession(sessionId);
        await workspaces.archiveSession(sessionId);
        await notifications.archived(sessionId);
        return { archived: true };
      },
    },
    {
      name: "list_pending_permissions",
      description: "List permission requests waiting on agents that you started.",
      access: "read",
      inputSchema: object({}),
      handler: (_args, context) => ({
        requests: chat
          .listSessions()
          .filter((s) => isStartedBy(s.sessionId, context.callerSessionId) && !isShared(s.cwd))
          .flatMap((s) =>
            s.pendingPermissions.filter((p) => !p.confirmation).map((p) => ({
              agentId: s.sessionId,
              requestId: p.id,
              toolName: p.toolName,
              summary: p.summary,
              command: p.command,
              input: p.input === undefined ? undefined : clip(p.input, MAX_TEXT_CHARS),
              cwd: p.cwd,
            })),
          ),
      }),
    },
    {
      name: "respond_to_permission",
      description: "Allow or deny a permission request of an agent that you started.",
      inputSchema: object(
        {
          agentId: AGENT_ID,
          requestId: text("ID of the request"),
          decision: text("Your answer", ["allow_once", "allow_session", "deny"]),
        },
        ["agentId", "requestId", "decision"],
      ),
      check: (args, context) => {
        if (!isStartedBy(String(args["agentId"]), context.callerSessionId)) {
          throw new AgentToolError(
            "You did not start this agent, so only the user can answer its requests",
          );
        }
        const target = agent(args["agentId"]);
        const caller = chat?.peekSession?.(context.callerSessionId);
        const callerWs = caller ? workspaces?.getWorkspace?.(caller.workspaceId) : undefined;
        if (caller && resolveSandboxMode(caller.sandboxMode, callerWs?.sandboxMode) === "workspace-write") {
          const targetWs = workspaces?.getWorkspace?.(target.workspaceId);
          if (resolveSandboxMode(target.sandboxMode, targetWs?.sandboxMode) !== "workspace-write") {
            throw new AgentToolError("Sandboxed agents cannot approve permissions for unsandboxed agents.");
          }
        }
        if (!target.pendingPermissions.some((p) => !p.confirmation && p.id === args["requestId"])) {
          throw new AgentToolError("That request is no longer waiting for an answer");
        }
      },
      preview: (args) => {
        const state = agent(args["agentId"]);
        const request = state.pendingPermissions.find((p) => p.id === args["requestId"]);
        if (!request) return {};
        const { toolName, summary, command, input, cwd } = request;
        return {
          summary: `Answer ${String(args["decision"])} to "${oneLine(summary)}" for agent ${named(state)}`,
          command: command ?? summary,
          cwd,
          details: {
            ...args,
            request: {
              toolName,
              summary,
              command,
              input: input === undefined ? undefined : clip(input, MAX_TEXT_CHARS),
              cwd,
            },
          },
        };
      },
      handler: async (args) => {
        try {
          await chat.respondPermission(
            String(args["agentId"]),
            String(args["requestId"]),
            args["decision"] as "allow_once" | "allow_session" | "deny",
          );
        } catch (err) {
          if (err instanceof PermissionNotFoundError) {
            throw new AgentToolError("That request is no longer waiting for an answer");
          }
          throw err;
        }
        return { answered: true };
      },
    },
  ];

  const places: AgentToolDefinition[] = [
    {
      name: "list_workspaces",
      description: "List the folders Gomsoon works in, with the git branch each is on.",
      access: "read",
      inputSchema: object({}),
      handler: (_args, context) => ({
        yourWorkspaceId: ownWorkspaceId(context),
        workspaces: workspaces
          .listWorkspaces()
          .map(listed),
      }),
    },
    {
      name: "create_workspace",
      description:
        "Add a workspace: an existing folder as it is, or, with worktree: true, a new git worktree of a repository on its own branch, so that agents there do not disturb other checkouts.",
      inputSchema: object({
        path: text(
          "Absolute folder path. With worktree, any folder of the repository; defaults to your workspace",
        ),
        name: text("Display name"),
        worktree: { type: "boolean", description: "Create a new git worktree" },
        branch: text("With worktree: name of the new branch. Left out, a random one is used"),
        base: text(
          "With worktree: what the new branch starts from. Default: the remote's default branch",
        ),
        existingBranch: text("With worktree: check out this branch instead of creating one"),
      }),
      check: (args, context) => {
        const caller = chat?.peekSession?.(context.callerSessionId);
        const callerWs = caller ? workspaces?.getWorkspace?.(caller.workspaceId) : undefined;
        if (caller && resolveSandboxMode(caller.sandboxMode, callerWs?.sandboxMode) === "workspace-write") {
          throw new AgentToolError("Sandboxed agents cannot create workspaces or git worktrees.");
        }
        const path = args["path"];
        if (path !== undefined && !isAbsolute(String(path))) {
          throw new AgentToolError("'path' must be absolute");
        }
        const branchArgs = ["branch", "base", "existingBranch"].filter((key) => args[key] !== undefined);
        if (args["worktree"] !== true) {
          if (path === undefined) throw new AgentToolError("'path' is required");
          if (branchArgs.length > 0) {
            throw new AgentToolError(`'${branchArgs[0]}' needs worktree: true`);
          }
        } else if (args["existingBranch"] !== undefined && branchArgs.length > 1) {
          throw new AgentToolError("'existingBranch' cannot be combined with 'branch' or 'base'");
        }
      },
      preview: (args, context) => {
        const cwd = String(args["path"] ?? chosenWorkspace({}, context).cwd);
        if (args["worktree"] !== true) return { summary: "Add a workspace folder", cwd };
        const branch = args["existingBranch"] ?? args["branch"];
        const on = branch ? ` on ${oneLine(visible(String(branch)))}` : "";
        const from = args["base"] ? ` from ${oneLine(visible(String(args["base"])))}` : "";
        const runs = "setup commands already allowed for this repository will run";
        return { summary: `Create a git worktree${on}${from}; ${runs}`, cwd };
      },
      handler: async (args, context) => {
        const name = (args["name"] as string | undefined)?.trim().slice(0, 140);
        refuseShared(String(args["path"] ?? chosenWorkspace({}, context).cwd));
        try {
          if (args["worktree"] !== true) {
            const result = await workspaces.createWorkspace({ cwd: String(args["path"]), name });
            const { id, name: shown, cwd } = result.workspace;
            return { workspace: { id, name: shown, path: cwd }, created: result.created };
          }
          const branch = args["existingBranch"]
            ? { kind: "existing" as const, name: String(args["existingBranch"]) }
            : {
                kind: "new" as const,
                name: args["branch"] as string | undefined,
                base: args["base"] as string | undefined,
              };
          const made = await worktrees.create(
            String(args["path"] ?? chosenWorkspace({}, context).cwd),
            { branch },
          );
          // A workspace that was only opened again keeps the name it has.
          const given = made.created ? name : undefined;
          if (given) await workspaces.renameWorkspace(made.workspace.id, given);
          return {
            workspace: listed({ ...made.workspace, name: given || made.workspace.name }),
            created: made.created,
            ...(made.created
              ? {}
              : { note: "That branch was already checked out, so its folder was opened. Others may work there." }),
            setup: setupNote(made.setup),
            ...(made.warnings.length > 0 ? { warnings: made.warnings } : {}),
          };
        } catch (err) {
          throw asToolError(err);
        }
      },
    },
    {
      name: "set_session_title",
      description: "Set this chat's title only. After reading an assigned ticket, use its ID and exact title with ticket=true. Otherwise use only when the user asks to rename this chat.",
      inputSchema: object({
        title: text("New chat title"),
        ticket: { type: "boolean", description: "Ticket title, never overrides a manual title" },
      }, ["title"]),
      check: (args) => {
        if (!String(args["title"]).trim()) throw new AgentToolError("'title' is empty");
      },
      preview: (args) => ({ summary: "Rename this chat to " + oneLine(String(args["title"])) }),
      handler: async (args, context) => ({
        renamed: await chat.setSessionTitle(context.callerSessionId, String(args["title"]), args["ticket"] === true),
      }),
    },
    {
      name: "set_session_goal",
      description:
        "Set or update this chat's persistent goal summary, structured plan document, and checklist steps. Call automatically when starting or updating multi-turn or multi-step work so the user can track progress and approve or revise the plan across turns and provider switches.",
      inputSchema: object({
        goal: text("Concise 1-line summary of the session goal"),
        planDocument: text("Optional detailed Markdown plan document for review"),
        steps: {
          type: "array",
          description: "Ordered checklist steps that persist across turns",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "Short description of the step" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "failed", "skipped"],
                description: "Current step status",
              },
            },
            required: ["content"],
          },
        },
      }),
      check: (args) => {
        const parsed = UpdateSessionGoalRequestSchema.safeParse(args);
        if (!parsed.success) {
          throw new AgentToolError(parsed.error.issues[0]?.message ?? "Invalid session goal");
        }
        if (
          parsed.data.goal === undefined &&
          parsed.data.planDocument === undefined &&
          parsed.data.steps === undefined
        ) {
          throw new AgentToolError("Provide at least one of 'goal', 'planDocument', or 'steps'");
        }
      },
      preview: (args) => ({
        summary: args["goal"]
          ? `Update session goal: ${oneLine(String(args["goal"]))}`
          : "Update session plan",
      }),
      handler: async (args, context) => {
        const parsed = UpdateSessionGoalRequestSchema.parse(args);
        const updated = await chat.updateSessionGoal(context.callerSessionId, parsed, "agent");
        return { updated: true, sessionGoal: updated.sessionGoal ?? null };
      },
    },
    {
      name: "clear_session_goal",
      description:
        "Clear this chat's persistent goal and plan once the task is complete or no longer relevant.",
      inputSchema: object({}),
      preview: () => ({ summary: "Clear session goal and plan" }),
      handler: async (_args, context) => {
        await chat.updateSessionGoal(context.callerSessionId, { clear: true }, "agent");
        return { cleared: true };
      },
    },
    {
      name: "rename_workspace",
      description: "Change a workspace's display name.",
      inputSchema: object({ workspaceId: WORKSPACE_ID, name: text("New name") }, [
        "workspaceId",
        "name",
      ]),
      check: (args) => {
        workspace(args["workspaceId"]);
        if (!String(args["name"]).trim()) throw new AgentToolError("'name' is empty");
      },
      preview: (args) => {
        const { name, cwd } = workspace(args["workspaceId"]);
        return { summary: `Rename workspace "${name}" to "${oneLine(String(args["name"]))}"`, cwd };
      },
      handler: async (args) => {
        await workspaces.renameWorkspace(
          workspace(args["workspaceId"]).id,
          String(args["name"]).trim().slice(0, 140),
        );
        return { renamed: true };
      },
    },
    {
      name: "archive_workspace",
      description:
        "Remove a workspace from the lists. The folder of a worktree Gomsoon made is deleted too, and its branch is kept; other folders are not touched. If that would lose work or stop something, the call fails, lists it and changes nothing: tell the user. Pass force: true only when the user agreed or the work is known to be disposable.",
      inputSchema: object(
        {
          workspaceId: WORKSPACE_ID,
          force: { type: "boolean", description: "Delete the worktree even though work is lost" },
        },
        ["workspaceId"],
      ),
      check: (args, context) => {
        const { id, cwd, worktree } = workspace(args["workspaceId"]);
        refuseShared(cwd);
        const caller = agent(context.callerSessionId);
        const callerState = chat?.peekSession?.(context.callerSessionId);
        const callerWs = callerState ? workspaces?.getWorkspace?.(callerState.workspaceId) : undefined;
        if (
          worktree
          && callerState
          && resolveSandboxMode(callerState.sandboxMode, callerWs?.sandboxMode) === "workspace-write"
        ) {
          throw new AgentToolError("Sandboxed agents cannot archive git worktrees.");
        }
        // By folder too: the caller's workspace may have been taken off the list.
        const inside = worktree && (caller.cwd === cwd || caller.cwd?.startsWith(`${cwd}/`));
        if (inside || worktrees.affected(id).some((w) => w.id === caller.workspaceId)) {
          throw new AgentToolError("You are working in that workspace");
        }
        const busy = chat.listSessions().some((s) => s.workspaceId === id && chat.isBusy(s.sessionId));
        // A worktree reports this with everything else it would cost, and force stops them.
        if (!worktree && busy) throw new AgentToolError("An agent is still running in that workspace");
      },
      preview: async (args) => {
        const { id, name, cwd, worktree } = workspace(args["workspaceId"]);
        const shown = oneLine(visible(name));
        const summary = worktree
          ? `Archive workspace "${shown}" and delete its worktree`
          : `Archive workspace "${shown}"`;
        if (args["force"] !== true) return { summary, cwd };
        // A forced call asks nothing else, so this card says what goes.
        const removal = await worktrees.removal(id);
        return {
          summary: `${summary}, even if work is lost`,
          cwd,
          // The command is all a notification carries, so it says which workspace too.
          command: [
            `In workspace "${oneLine(visible(name))}":`,
            ...(costLines(removal).length > 0 ? costLines(removal) : ["Nothing would be lost or stopped"]),
          ].join("\n"),
          seen: removal.confirmation,
        };
      },
      handler: async (args, context) => {
        refuseShared(workspace(args["workspaceId"]).cwd);
        try {
          // A card that was shown allows what it listed, not whatever is there by now.
          const result = await worktrees.archive(
            workspace(args["workspaceId"]).id,
            {
              byAgent: true,
              ...(context.seen === undefined ? { force: args["force"] === true } : { confirm: context.seen }),
            },
          );
          if (result.status === "blocked") throw new AgentToolError(blockedMessage(result.removal));
          const { status: _status, ...done } = result;
          return { archived: true, ...done };
        } catch (err) {
          throw asToolError(err);
        }
      },
    },
    {
      name: "list_providers",
      description: "List the providers, their models and efforts, and the access modes.",
      access: "read",
      inputSchema: object({}),
      handler: async () => {
        const catalogs = await deps.providers.discoverAll({
          timeoutMs: deps.getConfig().catalogRefreshTimeoutMs,
        });
        return {
          providers: catalogs.map((catalog) => ({
            id: catalog.provider,
            accessModes: accessModesFor(catalog.provider),
            available: catalog.available,
            error: catalog.error?.message,
            models: catalog.models.map((model) => ({
              id: model.id,
              isDefault: model.isDefault,
              efforts: model.reasoningLevels,
              defaultEffort: model.defaultReasoningLevel,
            })),
          })),
          accessModes: ACCESS_MODES,
        };
      },
    },
  ];

  const terminal = (terminalId: unknown, context: ToolContext) => {
    const found = terminals.get(String(terminalId));
    if (!found || (found.sessionId && found.sessionId !== context.callerSessionId)) {
      throw new AgentToolError(`Terminal not found: ${String(terminalId)}`);
    }
    return found;
  };

  const shells: AgentToolDefinition[] = [
    {
      name: "list_terminals",
      description: "List open terminals.",
      access: "read",
      inputSchema: object({ workspaceId: WORKSPACE_ID }),
      handler: (args, context) => ({
        terminals: terminals
          .list(args["workspaceId"] as string | undefined)
          .filter(t => !t.sessionId || t.sessionId === context.callerSessionId)
          .map(({ id, workspaceId, cwd, status, exitCode }) => ({
            id,
            workspaceId,
            cwd,
            status,
            exitCode,
          })),
      }),
    },
    {
      name: "create_terminal",
      description: "Open a shell in a workspace. The user sees it too.",
      inputSchema: object({ workspaceId: text("Workspace to open it in. Defaults to yours") }),
      check: (args, context) => {
        refuseShared(chosenWorkspace(args, context).cwd);
        const caller = chat?.peekSession?.(context.callerSessionId);
        const callerWs = caller ? workspaces?.getWorkspace?.(caller.workspaceId) : undefined;
        if (caller && resolveSandboxMode(caller.sandboxMode, callerWs?.sandboxMode) === "workspace-write") {
          throw new AgentToolError("Sandboxed agents cannot open unsandboxed host terminals.");
        }
      },
      preview: (args, context) => ({
        summary: "Open a terminal",
        cwd: chosenWorkspace(args, context).cwd,
      }),
      handler: (args, context) => {
        const { id, cwd } = chosenWorkspace(args, context);
        refuseShared(cwd);
        if (chat.isArchived(context.callerSessionId)) throw new AgentToolError("This chat is archived");
        const created = terminals.create({ workspaceId: id, sessionId: context.callerSessionId, cwd });
        return { terminal: { id: created.id, cwd } };
      },
    },
    {
      name: "read_terminal",
      description: "Read the latest output of a terminal.",
      access: "read",
      inputSchema: object(
        {
          terminalId: TERMINAL_ID,
          maxChars: { type: "integer", description: "Characters from the end (4000)" },
        },
        ["terminalId"],
      ),
      handler: (args, context) => {
        const snapshot = terminals.getSnapshot(terminal(args["terminalId"], context).id)!;
        const max = Math.min(
          Math.max((args["maxChars"] as number | undefined) ?? MAX_TEXT_CHARS, 1),
          50_000,
        );
        return {
          output: snapshot.data.replace(TERMINAL_CODES, "").slice(-max),
          status: snapshot.status,
          exitCode: snapshot.exitCode,
        };
      },
    },
    {
      name: "send_terminal_keys",
      description: "Type into a terminal: text first, then the named keys in order.",
      inputSchema: object(
        {
          terminalId: TERMINAL_ID,
          text: text("Text to type"),
          keys: { type: "array", items: text("Key name", Object.keys(KEYS)) },
        },
        ["terminalId"],
      ),
      check: (args, context) => {
        refuseShared(terminal(args["terminalId"], context).cwd);
        const caller = chat?.peekSession?.(context.callerSessionId);
        const callerWs = caller ? workspaces?.getWorkspace?.(caller.workspaceId) : undefined;
        if (caller && resolveSandboxMode(caller.sandboxMode, callerWs?.sandboxMode) === "workspace-write") {
          throw new AgentToolError("Sandboxed agents cannot send input to unsandboxed host terminals.");
        }
        if (!args["text"] && !(args["keys"] as string[] | undefined)?.length) {
          throw new AgentToolError("Give 'text', 'keys', or both");
        }
      },
      preview: (args, context) => {
        const keys = (args["keys"] as string[] | undefined) ?? [];
        const text = args["text"] as string | undefined;
        const typed = [text && visible(text), ...keys.map((k) => `[${k}]`)];
        const { cwd } = terminal(args["terminalId"], context);
        return {
          // The shell may have moved since; this is where it was opened.
          summary: `Type into a terminal opened in ${cwd}`,
          command: typed.filter(Boolean).join(" "),
          cwd,
        };
      },
      handler: (args, context) => {
        const keys = (args["keys"] as string[] | undefined) ?? [];
        const input = `${(args["text"] as string | undefined) ?? ""}${keys.map((k) => KEYS[k]).join("")}`;
        refuseShared(terminal(args["terminalId"], context).cwd);
        if (!terminals.write(terminal(args["terminalId"], context).id, input)) {
          throw new AgentToolError("That terminal has exited");
        }
        return { sent: true };
      },
    },
    {
      name: "close_terminal",
      description: "Close a terminal and end what runs in it.",
      inputSchema: object({ terminalId: TERMINAL_ID }, ["terminalId"]),
      check: (args, context) => void terminal(args["terminalId"], context),
      preview: (args, context) => ({ summary: "Close a terminal", cwd: terminal(args["terminalId"], context).cwd }),
      handler: (args, context) => ({ closed: terminals.kill(terminal(args["terminalId"], context).id) }),
    },
  ];

  return [...agents, ...places, ...shells];
}
