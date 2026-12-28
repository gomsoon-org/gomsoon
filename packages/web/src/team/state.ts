import type { TeamEvent, ChatSessionProvider } from "@gomsoon/protocol";
import type { ChatChoice } from "../lib/chat-options";

type State = Extract<TeamEvent, { type: "state" }>["body"];
type Chat = Extract<TeamEvent, { type: "chat" }>["body"];
export type Change = Extract<Extract<TeamEvent, { type: "file" }>["body"], { of: "change" }>;
export type Run = Extract<State, { of: "run" }> & {
  completion?: number;
  change?: Change;
  waiting?: boolean;
  permission?: string;
  error?: string;
};
export type Item = Extract<Chat, { of: "message" | "tool" }>;
export const shouldWarn = (last: string | null, current: string | null) =>
  current !== null && last !== current;
export const active = (run: Run) => run.state === "running" || run.state === "queued";
export const canReview = (run: Run, member: string | null, owner: boolean) =>
  !!member && (owner || run.member === member) && run.change?.state === "held";
export type TeamView = ReturnType<typeof reduceTeam>;
export function reduceTeam(events: TeamEvent[]) {
  const runs = new Map<string, Run>(),
    trees = new Map<string, Extract<State, { of: "tree" }>>(),
    chats = new Map<string, Extract<Chat, { of: "chat" }>>(),
    people = new Map<string, Extract<State, { of: "member" }>>();
  const items = new Map<string, Item>();
  let cursor = 0,
    name = "",
    ended = false;
  const share = events[0]?.share;
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.share !== share || e.seq !== cursor + 1) continue;
    cursor = e.seq;
    const b = e.body;
    if ("of" in b) {
      switch (b.of) {
        case "share":
          if (b.state === "active") name = b.name;
          else ended = true;
          break;
        case "member":
          people.set(b.member, b);
          break;
        case "tree":
          trees.set(b.tree, b);
          break;
        case "chat":
          chats.set(b.chat, b);
          break;
        case "run":
          runs.set(b.run, {
            ...runs.get(b.run),
            ...b,
            ...(b.state === "completed" ? { completion: cursor } : {}),
          });
          break;
        case "change": {
          const r = runs.get(b.run);
          if (r && r.tree === b.tree) r.change = b;
          break;
        }
        case "message":
          items.set("m:" + b.message, { ...b });
          break;
        case "delta": {
          const item = items.get("m:" + b.message);
          if (item?.of === "message" && item.run === b.run && item.chat === b.chat && item.tree === b.tree)
            item.text += b.text;
          break;
        }
        case "tool":
          items.set("t:" + b.call, b);
          break;
      }
    } else if (b.run) {
      const r = runs.get(b.run);
      if (!r) continue;
      if ("permission" in b) r.permission = b.state === "waiting" ? b.permission : undefined;
      else if ("code" in b) r.error = b.code;
      else r.waiting = b.state === "waiting";
    }
  }
  return { cursor, name, ended, runs, trees, chats, people, items };
}

export const completeHistory = (view: TeamView, count: number, latest: number) =>
  view.cursor > 0 && view.cursor === count && view.cursor >= latest;

export function taskTitles(view: TeamView, tree: string, chat: string | null) {
  const titles = new Map<string, string>();
  for (const item of view.items.values()) {
    if (
      item.of === "message" &&
      item.role === "user" &&
      item.tree === tree &&
      item.chat === chat &&
      item.run
    ) {
      const text = item.text.trim().replace(/\s+/g, " ");
      titles.set(item.run, text.length > 96 ? text.slice(0, 95) + "…" : text || "Attached file");
    }
  }
  return titles;
}

type Room = { share: string; owner: boolean };
type Draft = ChatChoice & {
  text: string;
  id: string;
  provider?: ChatSessionProvider;
  checked?: string | null;
};
const roomId = ({ share, owner }: Room) => JSON.stringify([share, owner]);

/** Owned by the workbench, not an individual mounted room. Only opaque version markers go to storage. */
export function createChatMemory() {
  const rooms = new Map<string, { member: string; drafts: Map<string, Draft> }>();
  const versions = new Map<string, string | null>();
  function forget(room: Room) {
    const id = roomId(room);
    rooms.get(id)?.drafts.clear();
    rooms.delete(id);
  }
  function open(room: Room, member: string) {
    const id = roomId(room);
    if (rooms.get(id)?.member !== member) {
      forget(room);
      rooms.set(id, { member, drafts: new Map() });
    }
    const entry = rooms.get(id)!;
    const key = (tree: string, chat: string | null) => JSON.stringify([tree, chat]);
    const marker = (tree: string, chat: string) =>
      "team.checked.v1:" + JSON.stringify([room.share, member, tree, chat]);
    return {
      member,
      draft: (tree: string, chat: string | null) => entry.drafts.get(key(tree, chat)),
      edit(tree: string, chat: string | null, draft?: Draft) {
        if (rooms.get(id) !== entry) return;
        if (draft) entry.drafts.set(key(tree, chat), draft);
        else entry.drafts.delete(key(tree, chat));
      },
      last(tree: string, chat: string) {
        const at = marker(tree, chat);
        if (versions.has(at)) return versions.get(at) ?? null;
        try {
          return globalThis.localStorage?.getItem(at) ?? null;
        } catch {
          return null;
        }
      },
      confirm(tree: string, chat: string, version: string | null) {
        if (rooms.get(id) !== entry) return;
        const at = marker(tree, chat);
        versions.set(at, version);
        try {
          if (version === null) globalThis.localStorage?.removeItem(at);
          else globalThis.localStorage?.setItem(at, version);
        } catch {
          // Storage may be disabled or full. The workbench still remembers this review.
        }
      },
    };
  }
  return { open, forget };
}
export type ChatMemory = ReturnType<typeof createChatMemory>;

export function selectPersonal(leave: (() => void) | undefined, navigate: (view: "workspace") => void) {
  leave?.();
  navigate("workspace");
}
