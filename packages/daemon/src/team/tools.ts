/**
 * The tools a shared run may call on the host. They read the shared history and
 * nothing else: the personal tools are never handed to a shared run.
 */
import type { Actor } from "@gomsoon/protocol";
import { allHistory, chatPage, type ChatItem } from "./history.js";
import { TeamError } from "./journal.js";
import { authorized } from "./roster.js";

const TOOLS = ["list_chats", "read_chat"] as const;
/** As much as one answer to a run takes. */
const PAGE = 256 * 1024;

export function teamTools(actor: Actor): readonly string[] {
  return authorized(actor) ? TOOLS : [];
}

/** The newest word on each shared chat. */
async function sharedChats(actor: Actor) {
  const chats = new Map<string, Extract<ChatItem, { of: "chat" }>>();
  for (const event of await allHistory(actor)) {
    if (event.type === "chat" && event.body.of === "chat") chats.set(event.body.chat, event.body);
  }
  return chats;
}

export async function callTeamTool(actor: Actor, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (!teamTools(actor).includes(name)) throw new TeamError("not_allowed");
  const chats = await sharedChats(actor);
  if (name === "list_chats") {
    return { chats: [...chats.values()].map(({ of: _of, ...chat }) => chat) };
  }
  const chat = chats.get(String(args["chat"]));
  if (!chat) throw new TeamError("not_found");
  const cursor = typeof args["cursor"] === "string" ? args["cursor"] : null;
  const limit = typeof args["limit"] === "number" ? args["limit"] : 100;
  return chatPage(actor, chat.tree, chat.chat, cursor, limit, PAGE);
}
