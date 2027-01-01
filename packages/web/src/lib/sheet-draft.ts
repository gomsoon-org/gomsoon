import { z } from "zod";
import { draftText, editDraft, type PromptDraft } from "../components/prompt-choices";
import type { Sheet, Values } from "./sheet";

// Positions, never labels or a search through free text, establish ownership.
const entry = z.object({
  origin: z.string(),
  id: z.string(),
  keys: z.array(z.string()),
  groups: z.array(z.string()),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  separator: z.boolean().optional(),
  sent: z.object({ choices: z.array(z.string()), note: z.string() }).optional(),
});
export type Entry = z.infer<typeof entry>;

export function readEntries(raw: unknown, text: string) {
  const parsed = entry.array().safeParse(raw);
  if (!parsed.success) return [];
  let end = 0;
  for (const e of parsed.data) {
    if (e.sent) continue;
    if (
      e.start < end ||
      e.end > text.length ||
      e.end <= e.start ||
      !text.slice(e.start, e.end).startsWith(e.id + ":")
    )
      return [];
    end = e.end;
  }
  return parsed.data;
}

function decode(e: Entry, text: string): Values[string] {
  if (e.sent) return { ...e.sent, sent: true };
  const raw = text.slice(e.start + e.id.length + 1, e.end).trimStart();
  const split = raw.indexOf("\nNote: ");
  const noteOnly = raw.startsWith("Note: ");
  let note = noteOnly ? raw.slice(6) : split < 0 ? "" : raw.slice(split + 7);
  const answer = noteOnly ? "" : split < 0 ? raw : raw.slice(0, split);
  const choices = e.groups.map(() => "");
  const extra: string[] = [];
  for (const part of answer.split("\n")) {
    const index = e.groups.reduce(
      (best, g, i) =>
        (!g || part.startsWith(g + " ")) && (best < 0 || g.length > e.groups[best].length) ? i : best,
      -1,
    );
    const key = part.slice(index >= 0 && e.groups[index] ? e.groups[index].length + 1 : 0).trim();
    if (index >= 0 && e.keys.includes(key)) choices[index] = key;
    else if (key) extra.push(part);
  }
  if (extra.length) note = [note, ...extra].filter(Boolean).join("\n");
  return { choices, note };
}

function encode(e: Entry, v: Values[string]) {
  const answer = e.groups
    .map((g, i) => (v.choices[i] ? [g, v.choices[i]].filter(Boolean).join(" ") : ""))
    .filter(Boolean)
    .join("\n");
  const body = [answer, v.note && "Note: " + v.note].filter(Boolean).join("\n");
  return body ? e.id + ": " + body : "";
}

export function sheetValues(draft: PromptDraft, origin: string): Values {
  const values: Values = Object.create(null);
  if (typeof draft !== "string")
    for (const e of draft.entries ?? []) {
      if (e.origin === origin) values[e.id] = decode(e, draft.text);
    }
  return values;
}

function replace(draft: PromptDraft, entry: Entry, value: Values[string]) {
  const text = draftText(draft);
  const entries = typeof draft === "string" ? [] : (draft.entries ?? []);
  const previous = entries.find((e) => e.origin === entry.origin && e.id === entry.id && !e.sent);
  let start = previous?.start ?? text.length;
  const end = previous?.end ?? start;
  const body = encode(entry, value);
  const separator = !previous && text && !text.endsWith("\n") && body ? "\n" : "";
  if (!body && start && text[start - 1] === "\n" && previous?.separator) start--;
  const left = text.slice(0, start) + separator;
  const updated = left + body + text.slice(end);
  const rest = entries
    .filter((e) => e !== previous)
    .map((e) =>
      !e.sent && e.start >= end
        ? { ...e, start: e.start + updated.length - text.length, end: e.end + updated.length - text.length }
        : e,
    );
  if (body)
    rest.push({
      ...entry,
      separator: previous?.separator ?? Boolean(separator),
      sent: undefined,
      start: left.length,
      end: left.length + body.length,
    });
  rest.sort((a, b) => a.start - b.start);
  const edited = editDraft(
    typeof draft === "string" ? draft : { ...draft, entries: undefined },
    updated,
    left.length + body.length,
  );
  return rest.length
    ? { ...(typeof edited === "string" ? { skills: [] } : edited), text: updated, entries: rest }
    : edited;
}

export function changeSheet(
  draft: PromptDraft,
  origin: string,
  sheet: Sheet,
  id: string,
  value: Values[string],
): PromptDraft {
  const q = sheet.questions.find((item) => item.id === id);
  if (!q) return draft;
  const names = q.screens.filter((s) => s.pick).map((s) => s.name);
  return replace(
    draft,
    {
      origin,
      id,
      keys: q.options.map((o) => o.key),
      groups: names.length > 1 ? names : [""],
      start: 0,
      end: 0,
    },
    value,
  );
}

export function normalizeSheet(draft: PromptDraft): PromptDraft {
  if (typeof draft === "string" || !draft.entries) return draft;
  let next: PromptDraft = draft;
  for (const e of draft.entries) {
    if (e.sent) continue;
    const value = decode(e, draft.text);
    if (encode(e, value) !== draft.text.slice(e.start, e.end)) next = replace(next, e, value);
  }
  return next;
}

export function afterSend(draft: PromptDraft): PromptDraft {
  if (typeof draft === "string" || !draft.entries?.length) return "";
  const history = new Map<string, Entry>();
  for (const e of draft.entries) {
    history.set(JSON.stringify([e.origin, e.id]), { ...e, start: 0, end: 0, sent: decode(e, draft.text) });
  }
  return { text: "", skills: [], entries: [...history.values()].slice(-100) };
}
