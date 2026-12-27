import type { TeamEvent } from "@gomsoon/protocol";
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
