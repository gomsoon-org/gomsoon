import {
  ChatSessionProviderSchema,
  PermissionModeSchema,
  type TeamEvent,
  type ChatSessionProvider,
} from "@gomsoon/protocol";
import type { ChatChoice } from "../lib/chat-options";
import { readReplies, withReplies, type PassageReply } from "../components/passage-replies";
import { draftText, type PromptDraft } from "../components/prompt-choices";
import { deviceStorage, writeCappedEnvelope } from "../lib/prompt-drafts";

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
  replies?: PassageReply[];
  id: string;
  provider?: ChatSessionProvider;
  checked?: string | null;
};
/** A message in the form of the personal message box. Shared chats offer no skills or answer sheets. */
export const promptOf = (draft?: Pick<Draft, "text" | "replies">): PromptDraft =>
  withReplies(draft?.text ?? "", draft?.replies ?? []);
export const fromPrompt = (prompt: PromptDraft): Pick<Draft, "text" | "replies"> => ({
  text: draftText(prompt),
  ...(typeof prompt !== "string" && prompt.replies?.length ? { replies: prompt.replies } : {}),
});
const roomId = ({ share, owner }: Room) => JSON.stringify([share, owner]);
const TEAM_DRAFTS_KEY = "gomsoon.teamDrafts.v1";

interface StoredTeamDraftRecord {
  share: string;
  owner: boolean;
  member: string;
  tree: string;
  chat: string | null;
  draft: Omit<Draft, "checked">;
  updatedAt: number;
}

function teamDraftKey(room: Room, member: string, tree: string, chat: string | null): string {
  return JSON.stringify([room.share, room.owner, member, tree, chat]);
}

function parseStoredTeamDraft(value: unknown): Omit<Draft, "checked"> | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  const replies = readReplies(candidate.replies);
  if (typeof candidate.text !== "string" || (!candidate.text && !replies.length)) return null;
  if (typeof candidate.id !== "string" || candidate.id.length === 0) return null;
  const provider =
    candidate.provider !== undefined
      ? ChatSessionProviderSchema.safeParse(candidate.provider).data
      : undefined;
  const mode = PermissionModeSchema.safeParse(candidate.mode).data;
  if (!mode) return null;
  const model = typeof candidate.model === "string" && candidate.model ? candidate.model : undefined;
  const effort = typeof candidate.effort === "string" && candidate.effort ? candidate.effort : undefined;
  return {
    id: candidate.id,
    text: candidate.text,
    mode,
    ...(replies.length ? { replies } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function readTeamDraftRecords(): Record<string, StoredTeamDraftRecord> {
  try {
    const raw = globalThis.localStorage?.getItem(TEAM_DRAFTS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const entries = (parsed as { entries?: unknown }).entries;
    if (!entries || typeof entries !== "object") return {};
    const valid: Record<string, StoredTeamDraftRecord> = {};
    for (const [k, v] of Object.entries(entries as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const rec = v as Record<string, unknown>;
      if (
        typeof rec.share !== "string" ||
        typeof rec.owner !== "boolean" ||
        typeof rec.member !== "string" ||
        typeof rec.tree !== "string" ||
        (rec.chat !== null && typeof rec.chat !== "string")
      ) {
        continue;
      }
      const draft = parseStoredTeamDraft(rec.draft);
      if (!draft) continue;
      const updatedAt =
        typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
      valid[k] = {
        share: rec.share,
        owner: rec.owner,
        member: rec.member,
        tree: rec.tree,
        chat: rec.chat,
        draft,
        updatedAt,
      };
    }
    return valid;
  } catch {
    return {};
  }
}

function writeTeamDraftRecords(records: Record<string, StoredTeamDraftRecord>): void {
  writeCappedEnvelope(TEAM_DRAFTS_KEY, Object.entries(records), deviceStorage());
}

/** Owned by the workbench, not an individual mounted room. Unsent drafts and version markers persist per room and member. */
export function createChatMemory() {
  const rooms = new Map<string, { member: string; drafts: Map<string, Draft> }>();
  const versions = new Map<string, string | null>();
  function forget(room: Room) {
    const id = roomId(room);
    rooms.get(id)?.drafts.clear();
    rooms.delete(id);
    const records = readTeamDraftRecords();
    let changed = false;
    for (const [k, rec] of Object.entries(records)) {
      if (rec.share === room.share && rec.owner === room.owner) {
        delete records[k];
        changed = true;
      }
    }
    if (changed) writeTeamDraftRecords(records);
  }
  function open(room: Room, member: string) {
    const id = roomId(room);
    const key = (tree: string, chat: string | null) => JSON.stringify([tree, chat]);
    if (rooms.has(id) && rooms.get(id)!.member !== member) {
      rooms.get(id)?.drafts.clear();
      rooms.delete(id);
    }
    if (!rooms.has(id)) {
      const drafts = new Map<string, Draft>();
      for (const rec of Object.values(readTeamDraftRecords())) {
        if (rec.share === room.share && rec.owner === room.owner && rec.member === member) {
          drafts.set(key(rec.tree, rec.chat), rec.draft);
        }
      }
      rooms.set(id, { member, drafts });
    }
    const entry = rooms.get(id)!;
    const marker = (tree: string, chat: string) =>
      "team.checked.v1:" + JSON.stringify([room.share, member, tree, chat]);
    return {
      member,
      draft: (tree: string, chat: string | null) => entry.drafts.get(key(tree, chat)),
      edit(tree: string, chat: string | null, draft?: Draft) {
        if (rooms.get(id) !== entry) return;
        if (draft) entry.drafts.set(key(tree, chat), draft);
        else entry.drafts.delete(key(tree, chat));
        const records = readTeamDraftRecords();
        const storageKey = teamDraftKey(room, member, tree, chat);
        if (draft && (draft.text.length > 0 || draft.replies?.length)) {
          const { checked: _, ...persisted } = draft;
          records[storageKey] = {
            share: room.share,
            owner: room.owner,
            member,
            tree,
            chat,
            draft: persisted,
            updatedAt: Date.now(),
          };
          writeTeamDraftRecords(records);
        } else if (storageKey in records) {
          delete records[storageKey];
          writeTeamDraftRecords(records);
        }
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
