import type { ChatMessage, ChatSessionProvider, ChatSessionState, ChatToolCall, PermissionMode } from "@gomsoon/protocol";
import { active, type Item, type Run, type TeamView } from "./state";

type Message = Extract<Item, { of: "message" }>;

/** A shared chat in the form that the chat screen shows. */
export interface TeamTranscript {
  messages: ChatMessage[];
  /** Who wrote each message, or whose task a reply belongs to. */
  members: Map<string, string | null>;
  /** The task that ends with a message. */
  results: Map<string, Run>;
  /** Tasks without a message of their own, such as a retry that has not answered yet. */
  loose: Run[];
  attachments: Map<string, NonNullable<Message["attachments"]>>;
}

const toolCall = ({ call, name, status, detail }: Extract<Item, { of: "tool" }>): ChatToolCall => ({
  id: call, name, status, summary: "", ...(detail === null ? {} : { output: detail }),
});

/** A reply belongs beside its request even when a later request finishes first. */
export function teamTranscript(view: TeamView, tree: string, chat: string | null): TeamTranscript {
  const messages: ChatMessage[] = [];
  const members: TeamTranscript["members"] = new Map();
  const results: TeamTranscript["results"] = new Map();
  const loose: Run[] = [];
  const attachments: TeamTranscript["attachments"] = new Map();
  const here = (place: { tree: string; chat: string | null }) => place.tree === tree && place.chat === chat;

  const runs = [...view.runs.values()].filter(here);
  const groups = new Map<string, Item[]>();
  const order: (Item | string)[] = [];
  for (const item of view.items.values()) {
    if (!here(item)) continue;
    if (!item.run) {
      order.push(item);
      continue;
    }
    if (!groups.has(item.run)) {
      groups.set(item.run, []);
      order.push(item.run);
    }
    groups.get(item.run)!.push(item);
  }
  // A retry has a run but no duplicate user message.
  for (const run of runs) if (!groups.has(run.run)) order.push(run.run);

  const add = (item: Message, more: Partial<ChatMessage> = {}) => {
    const message: ChatMessage = {
      id: item.message, role: item.role, text: item.text, timestamp: item.createdAt, streaming: false, toolCalls: [], ...more,
    };
    messages.push(message);
    members.set(item.message, item.member);
    if (item.attachments) attachments.set(item.message, item.attachments);
    return message;
  };

  /** Tools before the first text of a reply wait for it. */
  const addAll = (items: Item[], run?: Run) => {
    let asked: string | undefined;
    let reply: ChatMessage | undefined;
    const waiting: ChatToolCall[] = [];
    for (const item of items) {
      if (item.of === "tool") (reply?.toolCalls ?? waiting).push(toolCall(item));
      else if (item.role === "user") {
        asked = item.createdAt;
        add(item);
      } else {
        reply = add(item, { toolCalls: waiting.splice(0), ...(run ? { provider: run.provider, startedAt: asked } : {}) });
      }
    }
    const streaming = !!run && active(run) && !run.waiting;
    if (!reply && (waiting.length || (asked && streaming))) {
      // The ID its text will have, so that the row stays the same one.
      reply = add({
        of: "message", tree, chat: chat ?? "", role: "assistant", run: run?.run ?? null, member: run?.member ?? null,
        message: run ? `a-${run.run}` : `tools-${waiting[0]!.id}`,
        text: "", createdAt: asked ?? messages.at(-1)?.timestamp ?? new Date(0).toISOString(),
      }, { toolCalls: waiting, ...(run ? { provider: run.provider } : {}) });
    }
    if (reply) reply.streaming = streaming;
  };

  let earlier: Item[] = [];
  const flush = () => {
    addAll(earlier);
    earlier = [];
  };
  for (const entry of order) {
    if (typeof entry !== "string") {
      // The tools of a reply from before sharing come right after it.
      if (entry.of === "message") flush();
      earlier.push(entry);
      continue;
    }
    flush();
    const run = view.runs.get(entry);
    const before = messages.length;
    addAll(groups.get(entry) ?? [], run);
    if (!run) continue;
    if (messages.length > before) results.set(messages.at(-1)!.id, run);
    else loose.push(run);
  }
  flush();
  return { messages, members, results, loose, attachments };
}

/** The saved settings of a shared chat are this member's own draft settings. */
export function teamSession(
  key: string,
  messages: ChatMessage[],
  settings: { title: string; truncated: boolean; provider: ChatSessionProvider; mode: PermissionMode; model?: string; effort?: string },
): ChatSessionState {
  const { title, truncated, provider, mode, model, effort } = settings;
  return {
    sessionId: key, workspaceId: key, title, cwd: "", provider, mode, model, reasoningEffort: effort,
    // Members' tasks run side by side, so a running one never holds back the next message.
    status: "idle",
    revision: 0, pendingPermissions: [], messages, transcriptTruncated: truncated,
    updatedAt: messages.at(-1)?.timestamp ?? new Date(0).toISOString(),
  };
}
