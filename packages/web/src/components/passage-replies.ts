import { z } from "zod";
import type { PromptDraft } from "./prompt-choices";

/** A selected passage of an agent reply, and what the user answers to it. */
const reply = z.object({ id: z.string(), quote: z.string(), text: z.string() });
export type PassageReply = z.infer<typeof reply>;

export function readReplies(raw: unknown): PassageReply[] {
  return reply.array().safeParse(raw).data ?? [];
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
  change: Partial<Pick<PassageReply, "quote" | "text">>,
): PromptDraft {
  return withReplies(draft, draftReplies(draft).map((item) => (item.id === id ? { ...item, ...change } : item)));
}

export function removeReply(draft: PromptDraft, id: string): PromptDraft {
  return withReplies(draft, draftReplies(draft).filter((item) => item.id !== id));
}

/** Without the empty lines around it. The first line keeps its indentation, which matters in code. */
export const trimPassage = (text: string) => text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();

/** An edit can empty one side. Such a pair would reach the agent as something else. */
export const isIncomplete = ({ quote, text }: PassageReply) => !quote.trim() || !text.trim();

const renderPair = ({ quote, text }: PassageReply) =>
  `${trimPassage(quote).split("\n").map((line) => `> ${line}`.trimEnd()).join("\n")}\n\n${text.trim()}`;

/** Takes out the pairs that went with the sent message `prompt`. */
export function withoutSentReplies(draft: PromptDraft, prompt: string): PromptDraft {
  const replies = draftReplies(draft);
  const rest = replies.filter((item) => !`\n\n${prompt}\n\n`.includes(`\n\n${renderPair(item)}\n\n`));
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
