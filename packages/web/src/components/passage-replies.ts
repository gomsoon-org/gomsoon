import { z } from "zod";
import type { PromptDraft } from "./prompt-choices";

/** Where a commented passage lives inside one assistant message. */
const anchor = z
  .object({
    messageId: z.string().min(1),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  })
  .refine((a) => a.end > a.start);
export type PassageAnchor = z.infer<typeof anchor>;

/** A selected passage of an agent reply, and what the user answers to it. */
const reply = z.object({
  id: z.string(),
  quote: z.string(),
  text: z.string(),
  anchor: anchor.optional(),
  source: z.enum(["passage", "side", "pr"]).optional(),
});
export type PassageReply = z.infer<typeof reply>;

export function readReplies(raw: unknown): PassageReply[] {
  if (!Array.isArray(raw)) return [];
  const items: PassageReply[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Record<string, unknown>;
    const base = reply.omit({ anchor: true }).safeParse(candidate);
    if (!base.success) continue;
    const parsedAnchor = candidate.anchor === undefined ? undefined : anchor.safeParse(candidate.anchor).data;
    items.push(parsedAnchor ? { ...base.data, anchor: parsedAnchor } : base.data);
  }
  return items;
}

export function draftReplies(draft: PromptDraft): readonly PassageReply[] {
  return typeof draft === "string" ? [] : (draft.replies ?? []);
}

/** A draft with nothing but text stays a string. */
export function withReplies(draft: PromptDraft, replies: readonly PassageReply[]): PromptDraft {
  const { replies: _, ...rest } = typeof draft === "string" ? { text: draft, skills: [] } : draft;
  if (replies.length) return { ...rest, replies: [...replies] };
  return rest.skills.length || rest.entries?.length ? rest : rest.text;
}

export function addReply(draft: PromptDraft, added: PassageReply): PromptDraft {
  return withReplies(draft, [...draftReplies(draft), added]);
}

export function changeReply(
  draft: PromptDraft,
  id: string,
  change: Pick<PassageReply, "text">,
): PromptDraft {
  return withReplies(draft, draftReplies(draft).map((item) => (item.id === id ? { ...item, ...change } : item)));
}

export function removeReply(draft: PromptDraft, id: string): PromptDraft {
  return withReplies(draft, draftReplies(draft).filter((item) => item.id !== id));
}

/** Without the empty lines around it. The first line keeps its indentation, which matters in code. */
export const trimPassage = (text: string) => text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();

/** An edit can empty the reply text. Side-answer and PR quotes may be sent with or without a note. */
export const isIncomplete = ({ quote, text, source }: PassageReply) =>
  !quote.trim() || (source !== "side" && source !== "pr" && !text.trim());

const renderPair = ({ quote, text }: PassageReply) => {
  const quoted = trimPassage(quote).split("\n").map((line) => `> ${line}`.trimEnd()).join("\n");
  const note = text.trim();
  return note ? `${quoted}\n\n${note}` : quoted;
};

/** Takes out the pairs that went with the sent message `prompt`. */
export function withoutSentReplies(draft: PromptDraft, prompt: string): PromptDraft {
  const replies = draftReplies(draft);
  let remaining = `\n\n${prompt}\n\n`;
  const rest: PassageReply[] = [];
  for (const item of replies) {
    const needle = `\n\n${renderPair(item)}\n\n`;
    const at = remaining.indexOf(needle);
    if (at === -1) rest.push(item);
    else remaining = remaining.slice(0, at) + "\n\n" + remaining.slice(at + needle.length);
  }
  return rest.length === replies.length ? draft : withReplies(draft, rest);
}

/** Adds the pairs to the written message, `body`. */
export function renderReplies(replies: readonly PassageReply[], body: string): string {
  if (!replies.length) return body;
  const pairs = replies.map(renderPair);
  // Agents run a command only at the start of a message.
  const command = /^\s*[/$]\S/.test(body);
  return (command ? [body.trimEnd(), ...pairs] : [...pairs, body]).filter((part) => part.trim()).join("\n\n");
}
