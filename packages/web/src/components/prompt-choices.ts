import type { ChatSessionProvider, PromptSuggestion } from "@gomsoon/protocol";

export function activeToken(text: string, caret: number) {
  const match = /(?:^|\s)([/@])([^\s@"'<>]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[2]!;
  const kind = match[1] === "/" ? "slash" : "file";
  if (kind === "slash" && !/^[\w.:-]*$/.test(query)) return null;
  return { kind, start: caret - query.length - 1, end: caret, query } as const;
}

/** Typed paths and pasted text stay text. Only an explicit pick becomes a tag. */
export type PromptDraft = string | { tags: PromptSuggestion[]; text: string };

export function splitDraft(draft: PromptDraft) {
  return typeof draft === "string" ? { tags: [], text: draft } : draft;
}

export function taggedText(tags: PromptSuggestion[], text: string): PromptDraft {
  return tags.length ? { tags, text } : text;
}

export function renderPrompt(draft: PromptDraft, provider: ChatSessionProvider) {
  const { tags, text } = splitDraft(draft);
  const calls = tags.map(item => (provider === "codex" && item.kind === "skill" ? "$" : "/") + item.name);
  return [...calls, text].join("\n");
}

export function chooseItem(draft: PromptDraft, caret: number, item: PromptSuggestion) {
  const { text, tags } = splitDraft(draft);
  const token = activeToken(text, caret);
  if (!token) return { draft, caret };
  const before = text.slice(0, token.start);
  const after = text.slice(caret);
  if (item.kind === "file") {
    const path = /[\s"\\]/.test(item.name) ? JSON.stringify(item.name) : item.name;
    const left = before + "@" + path + (/^\s/.test(after) ? "" : " ");
    return { draft: taggedText(tags, left + after), caret: left.length };
  }
  return { draft: taggedText([...tags, item], before + after), caret: before.length };
}
