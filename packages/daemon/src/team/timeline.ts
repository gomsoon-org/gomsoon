/**
 * What connected members see as it happens. History events are numbered and
 * kept, so a member who reconnects asks only for what they missed. Who is typing
 * is neither: it lasts no longer than the connection that said it, and ending a
 * connection ends nothing else. A question a run has for its author is not
 * recorded either: it waits here for that member's connections, the current
 * ones and those still to come.
 */
import {
  TeamTypingSchema, type Actor, type TeamEvent, type TeamResponse, type TeamTyping,
} from "@gomsoon/protocol";
import { history } from "./history.js";
import { TeamError } from "./journal.js";
import { authorized, track } from "./roster.js";

type Message = TeamEvent | TeamTyping | TeamResponse;
type Listener = (message: Message) => void;

interface Watcher {
  actor: Actor;
  listener: Listener;
  /** The chats this connection is typing in, and their trees. */
  typing: Map<string, string>;
}

const watchers = new Map<string, Set<Watcher>>();
interface Question {
  member: string;
  message: TeamResponse;
  /** Says whether it still holds, for one that nobody withdraws. */
  stands?: () => boolean;
}
const questions = new Map<string, Set<Question>>();

/** Access is checked for every message, with nothing awaited before it is handed over. */
function tell({ actor, listener }: Watcher, message: Message) {
  if (!authorized(actor)) return;
  try {
    listener(message);
  } catch (error) {
    // One connection's failure must not keep the others from theirs.
    console.error("A shared chat listener failed:", error);
  }
}

/** Hands newly kept events to those watching the share. */
export function deliver(share: string, events: TeamEvent[]): void {
  for (const watcher of watchers.get(share) ?? []) {
    for (const event of events) tell(watcher, event);
  }
}

const listeners = new Set<(share: string, message: TeamResponse) => void>();

/** For the host's own process: hears of every question as it is put. */
export function onQuestion(listener: (share: string, message: TeamResponse) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * Puts a question, or something only this member is to know, to one member and
 * to nobody else: until the returned function withdraws it, or `stands` says no.
 */
export function ask(share: string, member: string, message: TeamResponse, stands?: () => boolean): () => void {
  const question: Question = { member, message, stands };
  const own = questions.get(share) ?? new Set();
  questions.set(share, own.add(question));
  for (const listener of listeners) {
    try {
      listener(share, message);
    } catch (error) {
      console.error("A shared project's question could not be announced:", error);
    }
  }
  for (const watcher of watchers.get(share) ?? []) {
    if (watcher.actor.member === member) tell(watcher, message);
  }
  return () => void own.delete(question);
}

/** The events after `cursor`, as many as one answer holds. Ask again from the last one. */
export function replay(actor: Actor, cursor: number): Promise<TeamEvent[]> {
  if (!Number.isSafeInteger(cursor) || cursor < 0) return Promise.reject(new TeamError("invalid"));
  return history(actor, cursor);
}

/** One connection of a member. It is dropped by `close`, or when the member loses access. */
export function watch(actor: Actor, listener: Listener): {
  typing(tree: string, chat: string, active: boolean): void;
  /** Tells again what still waits for this member; what has ended is not among it. */
  pending(): void;
  close(): void;
} {
  const watcher: Watcher = { actor, listener, typing: new Map() };
  const own = watchers.get(actor.share) ?? new Set();
  const forget = track(actor, close);
  watchers.set(actor.share, own.add(watcher));
  function pending() {
    const asked = questions.get(actor.share);
    for (const question of asked ?? []) {
      if (question.stands && !question.stands()) asked!.delete(question);
      else if (question.member === actor.member) tell(watcher, question.message);
    }
  }
  pending();

  function show(tree: string, chat: string, active: boolean) {
    const message = TeamTypingSchema.safeParse({
      version: 1, share: actor.share, type: "typing", body: { tree, chat, member: actor.member, active },
    });
    if (!message.success) throw new TeamError("invalid");
    for (const other of own) {
      if (other.actor.member !== actor.member) tell(other, message.data);
    }
  }
  function close() {
    if (!own.delete(watcher)) return;
    for (const [chat, tree] of watcher.typing) show(tree, chat, false);
    forget();
  }

  return {
    pending() {
      if (!own.has(watcher) || !authorized(actor)) throw new TeamError("not_allowed");
      pending();
    },
    typing(tree, chat, active) {
      if (!own.has(watcher) || !authorized(actor)) throw new TeamError("not_allowed");
      show(tree, chat, active);
      if (active) watcher.typing.set(chat, tree);
      else watcher.typing.delete(chat);
    },
    close,
  };
}
