import {
  ChatPlanSchema,
  ChatSessionStateSchema,
  ChatThoughtSchema,
  ChatToolCallSchema,
  ContextUsageSchema,
  ImportedSessionRecordSchema,
  LoopPauseStateSchema,
  PermissionDecisionSchema,
  PermissionRequestSchema,
  RemoteSessionCursorSchema,
  SidebarStateSchema,
  TerminalSessionSummarySchema,
  WorkspaceRecordSchema,
  type ChatSessionState,
  type RemoteSessionPage,
} from "@gomsoon/protocol";
import { z } from "zod";

/** The daemon sent a chat that this app cannot show. */
export class UnreadableChatError extends Error {
  constructor(readonly sessionId: string | null) {
    super("The app could not read this chat");
    this.name = "UnreadableChatError";
  }
}

export function readChat(raw: unknown): ChatSessionState {
  const parsed = ChatSessionStateSchema.safeParse(raw);
  if (!parsed.success) throw new UnreadableChatError(chatIdOf(raw));
  return parsed.data;
}

const id = z.string().min(1);
const revision = z.number().int().nonnegative().optional();
const inTurn = { sessionId: id, turnId: id, revision };
const cells = z.number().int().min(1).max(1_000);
const size = z.enum(["mine", "other", "free"]);

/** Messages that are used as they are. The hello and the lists are read entry by entry below. */
const MESSAGES: Record<string, z.ZodTypeAny> = {
  chat_session_deleted: z.object({ sessionId: id }).passthrough(),
  chat_session_updated: z.object({ session: ChatSessionStateSchema }).passthrough(),
  chat_turn_delta: z.object({ ...inTurn, messageId: id, delta: z.string() }).passthrough(),
  chat_context_updated: z.object({ ...inTurn, usage: ContextUsageSchema.nullable() }).passthrough(),
  chat_tool_call: z.object({ ...inTurn, messageId: id, toolCall: ChatToolCallSchema }).passthrough(),
  chat_thought: z.object({ ...inTurn, messageId: id, thought: ChatThoughtSchema }).passthrough(),
  chat_plan: z.object({ ...inTurn, messageId: id, plan: ChatPlanSchema }).passthrough(),
  chat_permission_requested: z.object({ permission: PermissionRequestSchema, revision }).passthrough(),
  chat_permission_resolved: z
    .object({ sessionId: id, permissionId: id, decision: PermissionDecisionSchema, revision })
    .passthrough(),
  chat_loop_paused: z
    .object({ sessionId: id, pause: LoopPauseStateSchema, revision })
    .passthrough(),
  chat_loop_resolved: z
    .object({ sessionId: id, pauseId: id, action: z.enum(["resumed", "dismissed"]), revision })
    .passthrough(),
  chat_turn_finished: z
    .object({
      ...inTurn,
      status: z.enum(["completed", "cancelled", "error"]),
      error: z.string().optional(),
    })
    .passthrough(),
  terminal_snapshot: z
    .object({
      terminalId: id,
      data: z.string(),
      status: z.enum(["running", "exited"]),
      exitCode: z.number().nullish(),
      cols: cells.optional(),
      rows: cells.optional(),
      size: size.optional(),
    })
    .passthrough(),
  terminal_output: z
    .object({ terminalId: id, data: z.string(), replay: z.boolean().optional() })
    .passthrough(),
  terminal_exit: z.object({ terminalId: id, exitCode: z.number().nullish() }).passthrough(),
  terminal_size: z.object({ terminalId: id, cols: cells, rows: cells, size }).passthrough(),
};

const LISTS: Record<string, z.ZodTypeAny> = {
  workspaces: WorkspaceRecordSchema,
  importedSessions: ImportedSessionRecordSchema,
  changedSessions: ImportedSessionRecordSchema,
  chatSessions: ChatSessionStateSchema,
  terminals: TerminalSessionSummarySchema,
};

function chatIdOf(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { sessionId, session, permission } = raw as Record<string, unknown>;
  if (typeof sessionId === "string") return sessionId;
  return chatIdOf(session) ?? chatIdOf(permission);
}

/** Leaves out the entries that cannot be read, and returns the chats among them. */
function readLists(message: Record<string, unknown>): string[] {
  const unreadable: string[] = [];
  for (const [key, schema] of Object.entries(LISTS)) {
    if (message[key] === undefined) continue;
    const items = Array.isArray(message[key]) ? (message[key] as unknown[]) : [];
    message[key] = items.flatMap((item) => {
      const parsed = schema.safeParse(item);
      if (parsed.success) return [parsed.data as unknown];
      const chat = key === "chatSessions" ? chatIdOf(item) : null;
      if (chat) unreadable.push(chat);
      return [];
    });
  }
  return unreadable;
}

/**
 * Reads a message from a paired Mac, which may run another version or be faulty. A malformed one
 * would otherwise reach the screens and stop the whole app. `message` is null when none of it can
 * be used; `unreadable` lists the chats that were affected.
 */
export function checkRemoteMessage(raw: Record<string, unknown>): {
  message: Record<string, unknown> | null;
  unreadable: string[];
} {
  const type = String(raw["type"]);
  if (type === "chat_unreadable") {
    const sessionId = raw["sessionId"];
    return { message: null, unreadable: typeof sessionId === "string" ? [sessionId] : [] };
  }
  const schema = Object.hasOwn(MESSAGES, type) ? MESSAGES[type] : undefined;
  if (schema) {
    const parsed = schema.safeParse(raw);
    if (parsed.success) return { message: parsed.data as Record<string, unknown>, unreadable: [] };
    const chat = type.startsWith("chat_") ? chatIdOf(raw) : null;
    return { message: null, unreadable: chat ? [chat] : [] };
  }
  const message = { ...raw };
  const unreadable = readLists(message);
  if (message["sidebarState"] !== undefined) {
    message["sidebarState"] = SidebarStateSchema.safeParse(message["sidebarState"]).data;
  }
  if (message["nextSessions"] !== undefined) {
    message["nextSessions"] = RemoteSessionCursorSchema.safeParse(message["nextSessions"]).data ?? null;
  }
  return { message, unreadable };
}

/** A page of the session list, without the entries that cannot be read. */
export function readSessionPage(raw: Record<string, unknown>): RemoteSessionPage {
  const page: Record<string, unknown> = {
    chatSessions: raw["chatSessions"] ?? [],
    importedSessions: raw["importedSessions"] ?? [],
  };
  readLists(page);
  const next = RemoteSessionCursorSchema.safeParse(raw["next"]).data ?? null;
  return { ...page, next } as RemoteSessionPage;
}
