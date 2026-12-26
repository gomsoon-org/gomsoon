/**
 * What members of a shared project read of its chats. Events are built from the
 * host's own chat records field by field: nothing is copied over whole, so a
 * field the host adds later stays on the host until it is put here by name.
 */
import { createHash, randomUUID } from "node:crypto";
import { posix, relative, resolve, sep } from "node:path";
import type { Actor, ChatAttachment, ChatMessage, ChatSessionState, ChatToolCall, TeamEvent } from "@gomsoon/protocol";
import { TeamError } from "./journal.js";
import { authorized } from "./roster.js";

/** The IDs of the chats whose tree the reader may see. */
export function visibleIds(allowedTrees: string[], chats: { id: string; tree: string }[]): string[] {
  const allowed = new Set(allowedTrees);
  return chats.filter((chat) => allowed.has(chat.tree)).map((chat) => chat.id);
}

type EventOf<Type extends TeamEvent["type"]> = Extract<TeamEvent, { type: Type }>;
export type ChatItem = EventOf<"chat">["body"];

export interface HistoryTree {
  tree: string;
  name: string;
  state: "active" | "removed";
  /** How the host spells the tree's folder, to tell which paths are inside it. */
  folders: string[];
  /** The files the owner was shown as shared. */
  files: ReadonlySet<string>;
}

export interface HistoryChat {
  tree: string;
  state: ChatSessionState;
  archived: boolean;
  truncated: boolean;
  /** The files of its messages that the host still has, by the host's own ID. */
  files: ReadonlyMap<string, ChatAttachment>;
}

/** As much as one message or tool result carries. */
const TEXT_LIMIT = 256 * 1024;
const EVENT_LIMIT = 500;

/** Tools that run a command: what was run and what it printed are shared. */
const COMMAND_TOOLS = new Set([
  "Bash", "Command", "commandExecution", "command_execution", "shell", "exec_command", "run_shell_command",
  "run_command", "local_shell_call",
]);
/** Tools that work on named files: shared only when every name is a shared file. */
const FILE_TOOLS = new Set([
  "Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "FileChange", "fileChange", "file_change",
]);
/** Names that say nothing about the host. Any other name might, so it is replaced. */
const PLAIN_TOOLS = new Set([
  ...COMMAND_TOOLS, ...FILE_TOOLS, "Glob", "Grep", "LS", "Task", "Agent", "TodoWrite", "WebFetch", "WebSearch",
]);

/** IDs of the host's own, which may be a provider's, are not handed on. */
const hidden = (prefix: string, ...parts: string[]) =>
  `${prefix}-${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32)}`;

/** What stands for a chat's uploaded file, in place of the ID its uploader chose. */
export const attachmentRef = (chat: string, id: string): string => hidden("a", chat, id);

const MIME_TYPE = /^[a-z0-9][\w!#$&^.+-]*\/[a-z0-9][\w!#$&^.+-]*$/i;

/** One line, as titles and names must be. */
const label = (text: string, fallback: string) =>
  text.replace(/\p{Cc}+/gu, " ").trim().slice(0, 200).trim() || fallback;

/** A file of the tree by its shared name, or nothing. */
function sharedPath(path: unknown, cwd: string, tree: HistoryTree): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  const absolute = resolve(cwd, path);
  for (const folder of tree.folders) {
    const name = relative(folder, absolute).split(sep).join(posix.sep);
    if (tree.files.has(name)) return name;
  }
  return undefined;
}

function parsed(input: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(input ?? "");
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    // Cut short, or not JSON at all.
    return undefined;
  }
}

/** What of one tool call may be shown, or null when its scope cannot be told. */
function detail(call: ChatToolCall, cwd: string, tree: HistoryTree): string | null {
  const input = parsed(call.input);
  if (COMMAND_TOOLS.has(call.name)) {
    const given = input?.["command"] ?? input?.["cmd"];
    // A summary made of the whole input carries the host's own fields, its folder among them.
    const summary = call.summary.startsWith("{") ? "" : call.summary;
    const command = Array.isArray(given) ? given.map(String).join(" ") : typeof given === "string" ? given : summary;
    const output = typeof call.output === "string" ? call.output : "";
    return [command, output].filter(Boolean).join("\n").slice(0, TEXT_LIMIT) || null;
  }
  if (!FILE_TOOLS.has(call.name)) return null;
  const changes = input?.["changes"];
  const named = Array.isArray(changes)
    ? changes.map((change) => (change as { path?: unknown } | null)?.path)
    : [input ? (input["file_path"] ?? input["notebook_path"] ?? input["path"]) : call.summary];
  const names = named.map((path) => sharedPath(path, cwd, tree));
  if (!names.length || names.some((name) => name === undefined)) return null;
  // Only what was read is the file's own. What the other tools answer names host folders.
  const read = call.name === "Read" && call.status === "done" ? call.output : undefined;
  return [...names, read].filter(Boolean).join("\n").slice(0, TEXT_LIMIT);
}

/** Lines the host wrote to the chat rather than anyone in it. */
function hostNote(message: ChatMessage): boolean {
  return message.role === "system" || !!message.plugin || message.streaming ||
    (message.role === "user" && message.text.startsWith("[Gomsoon] "));
}

/**
 * A failed turn's text is the host's own reason, which can name an account or a
 * folder of its. Records made before the mark are told by how the reason starts.
 */
function textOf(message: ChatMessage): string {
  const failed = message.role === "assistant" && (message.hostError ?? message.text.startsWith("Error: "));
  return failed ? "Error: the reply failed" : message.text;
}

/** The uploads sent with the messages that a share would take in. */
export const sentFiles = (state: ChatSessionState): string[] =>
  state.messages.flatMap((message) => (hostNote(message) ? [] : (message.attachments ?? []).map((file) => file.id)));

/** What a share says of a chat's uploaded file. */
export function teamFile(chat: string, id: string, { name, mimeType, size }: ChatAttachment) {
  return {
    attachment: attachmentRef(chat, id),
    name: label(name, "file"),
    mimeType: MIME_TYPE.test(mimeType) ? mimeType : "application/octet-stream",
    size,
  };
}

function itemsOf({ tree: id, state, archived, truncated, files }: HistoryChat, tree: HistoryTree): ChatItem[] {
  const chat = state.sessionId;
  const items: ChatItem[] = [
    { of: "chat", tree: id, chat, title: label(state.title, "Chat"), archived, truncated },
  ];
  state.messages.forEach((message, index) => {
    if (hostNote(message)) return;
    const text = textOf(message);
    const attachments = (message.attachments ?? []).flatMap(({ id: file }) => {
      const stored = files.get(file);
      return stored ? [teamFile(chat, file, stored)] : [];
    });
    // A message that was only a file is one, even when the file can no longer be named.
    const length = text.length || (message.attachments?.length ? 1 : 0);
    for (let at = 0; at < length; at += TEXT_LIMIT) {
      items.push({
        of: "message", tree: id, chat, message: hidden("m", chat, String(index), message.id, String(at)),
        member: null, run: null, role: message.role === "user" ? "user" : "assistant",
        text: text.slice(at, at + TEXT_LIMIT), createdAt: message.timestamp,
        ...(at === 0 && attachments.length ? { attachments } : {}),
      });
    }
    for (const call of message.toolCalls) {
      items.push({
        of: "tool", tree: id, chat, run: null, call: hidden("c", chat, String(index), call.id),
        name: call.name.startsWith("mcp__") ? "External tool" : PLAIN_TOOLS.has(call.name) ? call.name : "Tool",
        status: call.status,
        detail: detail(call, state.cwd, tree),
      });
    }
  });
  return items;
}

/** An event before the host has given it its place. */
export type Entry = TeamEvent extends infer Event
  ? Event extends TeamEvent ? Pick<Event, "type" | "body"> : never
  : never;

/** Puts `bodies` after the last event of a share, as caused by `request` or by the host itself. */
export function follow(
  share: string, events: TeamEvent[], bodies: Entry[], request = `host-${randomUUID()}`,
): TeamEvent[] {
  let seq = events.at(-1)?.seq ?? 0;
  return [
    ...events,
    ...bodies.map((event) => ({ version: 1 as const, share, request, seq: ++seq, ...event }) as TeamEvent),
  ];
}

/** The history a share starts with. */
export function startingHistory(share: string, name: string, trees: HistoryTree[], chats: HistoryChat[]): TeamEvent[] {
  const byId = new Map(trees.map((tree) => [tree.tree, tree]));
  return follow(share, [], [
    { type: "state", body: { of: "share", state: "active", name: label(name, "Project") } },
    ...trees.map((tree) => ({
      type: "state" as const,
      body: { of: "tree" as const, tree: tree.tree, name: label(tree.name, "Folder"), revision: 0, state: tree.state },
    })),
    ...chats.flatMap((chat) => itemsOf(chat, byId.get(chat.tree)!)).map((body) => ({ type: "chat" as const, body })),
  ]);
}

export interface HistorySource {
  /** Every event of one share, in order. */
  read(share: string): Promise<TeamEvent[]>;
  /** Where the host keeps the file a chat's reference stands for, if it can vouch for it. */
  file(chat: string, attachment: string): Promise<{ path: string; size: number } | undefined>;
}

let source: HistorySource | undefined;

/** Installed by the daemon that holds the team folder. */
export function configureTeamHistory(history: HistorySource | undefined): void {
  source = history;
}

/** All of a share's events, for an actor who may still read them when they are handed over. */
export async function allHistory(actor: Actor): Promise<TeamEvent[]> {
  if (!authorized(actor)) throw new TeamError("not_allowed");
  if (!source) throw new TeamError("unavailable");
  const events = await source.read(actor.share);
  if (!authorized(actor)) throw new TeamError("not_allowed");
  return events;
}

/**
 * A message's file, for an actor who may read the chat it was sent to. The path
 * is for the daemon to read the bytes from, without following a link, and is
 * never sent on.
 */
export async function attachmentFile(
  actor: Actor, tree: string, chat: string, attachment: string,
): Promise<{ path: string; name: string; mimeType: string; size: number }> {
  const named = (await allHistory(actor))
    .flatMap((event) =>
      event.type === "chat" && event.body.of === "message" && event.body.tree === tree && event.body.chat === chat
        ? (event.body.attachments ?? [])
        : [],
    )
    .find((file) => file.attachment === attachment);
  const stored = named && (await source?.file(chat, attachment));
  if (!authorized(actor)) throw new TeamError("not_allowed");
  if (!named || !stored || stored.size !== named.size) throw new TeamError("not_found");
  return { path: stored.path, name: named.name, mimeType: named.mimeType, size: named.size };
}

/** The events after `after`, as many as one answer holds. Ask again from the last one. */
export async function history(actor: Actor, after: number): Promise<TeamEvent[]> {
  const events = await allHistory(actor);
  return events.filter((event) => event.seq > after).slice(0, EVENT_LIMIT);
}

/**
 * One chat, newest page first. `next` asks for the page before and is null at
 * the start of what the host has.
 */
export async function chatPage(
  actor: Actor, tree: string, chat: string, cursor: string | null, limit: number,
): Promise<{ tree: string; chat: string; items: ChatItem[]; next: string | null }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > EVENT_LIMIT) throw new TeamError("invalid");
  const before = cursor === null ? Infinity : Number(/^s(\d{1,15})$/.exec(cursor)?.[1] ?? NaN);
  if (Number.isNaN(before)) throw new TeamError("invalid");
  const events = await allHistory(actor);
  const found = events.filter(
    (event): event is EventOf<"chat"> => event.type === "chat" && event.body.tree === tree && event.body.chat === chat,
  );
  if (!found.length) throw new TeamError("not_found");
  const earlier = found.filter((event) => event.seq < before);
  const page = earlier.slice(-limit);
  return {
    tree,
    chat,
    items: page.map((event) => event.body),
    next: earlier.length > page.length ? `s${page[0]!.seq}` : null,
  };
}
