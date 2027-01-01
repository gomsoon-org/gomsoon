import type { Entry } from "../lib/sheet-draft";
import { draftReplies, renderReplies, type PassageReply } from "./passage-replies";
import type { ChatSessionProvider, PromptSuggestion } from "@gomsoon/protocol";

export function activeToken(text: string, caret: number) {
  const match = /(?:^|\s)([/@])([^\s@"'<>]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[2]!;
  const kind = match[1] === "/" ? "slash" : "file";
  if (kind === "slash" && !/^[\w.:-]*$/.test(query)) return null;
  return { kind, start: caret - query.length - 1, end: caret, query } as const;
}

/** Only explicit skill picks use Codex syntax. Identical paths and pasted text stay literal. */
type SkillPick = { start: number; name: string };
export type PromptDraft = string | { text: string; skills: SkillPick[]; entries?: Entry[]; replies?: PassageReply[] };

export function draftText(draft: PromptDraft) {
  return typeof draft === "string" ? draft : draft.text;
}

function moveEntries(entries: Entry[], text: string, from: number, oldEnd: number, delta: number) {
  const next: Entry[] = [];
  for (const e of entries) {
    if (e.sent || e.end < from || (e.end === from && (oldEnd !== from || text[from] === "\n"))) next.push(e);
    else if (e.start >= oldEnd) next.push({ ...e, start:e.start+delta, end:e.end+delta });
    else if (from >= e.start + e.id.length + 1 && oldEnd <= e.end)
      next.push({ ...e, end:e.end+delta });
    // An edit across a label or several answers detaches the surviving free text.
  }
  return next;
}

export function editDraft(draft: PromptDraft, text: string, caret: number): PromptDraft {
  if (typeof draft === "string") return text;
  if (text === draft.text) return draft;
  // A textarea edit replaces one range. Anchor the suffix at the new caret
  // so deleting one of two identical lines keeps the right occurrence.
  const delta = text.length - draft.text.length;
  const oldEnd = caret - delta;
  const sameSuffix = oldEnd >= 0 && text.slice(caret) === draft.text.slice(oldEnd);
  let prefix = 0;
  while (prefix < Math.min(caret, oldEnd) && text[prefix] === draft.text[prefix]) prefix++;
  const skills: SkillPick[] = [];
  for (const pick of draft.skills) {
    const end = pick.start + 1 + pick.name.length;
    if (end <= prefix) skills.push(pick);
    else if (sameSuffix && pick.start >= oldEnd) skills.push({ ...pick, start: pick.start + delta });
  }
  const replies = draft.replies?.length ? { replies: draft.replies } : undefined;
  if (draft.entries) {
    const entries = moveEntries(draft.entries, text, prefix, sameSuffix ? oldEnd : draft.text.length, delta);
    if (entries.length) return { text, skills, entries, ...replies };
  }
  return skills.length || replies ? { text, skills, ...replies } : text;
}

export function renderPrompt(draft: PromptDraft, provider: ChatSessionProvider) {
  return renderReplies(draftReplies(draft), renderText(draft, provider));
}

function renderText(draft: PromptDraft, provider: ChatSessionProvider) {
  if (typeof draft === "string" || provider !== "codex") return draftText(draft);
  const { text, skills } = draft;
  let result = "";
  let from = 0;
  for (const { start, name } of skills) {
    const end = start + name.length + 1;
    if ((start && !/\s/.test(text[start - 1]!)) || (end < text.length && !/\s/.test(text[end]!))) continue;
    result += text.slice(from, start) + "$";
    from = start + 1;
  }
  return result + text.slice(from);
}

export function chooseItem(draft: PromptDraft, caret: number, item: PromptSuggestion) {
  const text = draftText(draft);
  const token = activeToken(text, caret);
  if (!token) return { draft, caret };
  const before = text.slice(0, token.start);
  const after = text.slice(caret);
  const file = item.kind === "file";
  const name = file && /[\s"\\]/.test(item.name) ? JSON.stringify(item.name) : item.name;
  const left = before + (file ? "@" : "/") + name;
  const reuseSpace = file ? /^\s/.test(after) : after.startsWith(" ");
  const value = left + (reuseSpace ? "" : " ") + after;
  const next = editDraft(draft, value, left.length + (reuseSpace ? 0 : 1));
  const position = left.length + (file && reuseSpace ? 0 : 1);
  if (item.kind !== "skill") return { draft: next, caret: position };
  const skills = typeof next === "string" ? [] : next.skills.filter(s => s.start !== token.start);
  skills.push({ start: token.start, name });
  skills.sort((a, b) => a.start - b.start);
  return { draft: { ...(typeof next === "string" ? {} : next), text: value, skills }, caret: position };
}
