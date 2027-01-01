import { expect, it } from "vitest";
import { withoutSentDraft } from "../failed-sends";
import { loadPromptDrafts, savePromptDrafts, type DraftStorage } from "../lib/prompt-drafts";
import type { Sheet } from "../lib/sheet";
import { changeSheet } from "../lib/sheet-draft";
import { addReply, changeReply, draftReplies, isIncomplete, removeReply } from "./passage-replies";
import { chooseItem, draftText, editDraft, renderPrompt, type PromptDraft } from "./prompt-choices";

const first = { id: "1", quote: "Keep each draft.", text: "Sync them." };
const second = { id: "2", quote: "Keep each draft.", text: "Not here." };

it("sends each quote with its reply, then the free text", () => {
  const draft = addReply(addReply("Go ahead.", first), second);
  expect(draftText(draft)).toBe("Go ahead.");
  expect(renderPrompt(draft, "claude")).toBe(
    "> Keep each draft.\n\nSync them.\n\n> Keep each draft.\n\nNot here.\n\nGo ahead.",
  );
});

it("quotes every line of a passage, also the empty ones", () => {
  const draft = addReply("", { id: "1", quote: "One\n\nTwo", text: "Yes" });
  expect(renderPrompt(draft, "codex")).toBe("> One\n>\n> Two\n\nYes");
});

it("keeps a command at the start, where the agents look for it", () => {
  const { draft } = chooseItem("/rev", 4, { name: "review", kind: "skill" });
  expect(renderPrompt(addReply(draft, first), "claude")).toBe("/review\n\n> Keep each draft.\n\nSync them.");
  expect(renderPrompt(addReply(draft, first), "codex")).toBe("$review\n\n> Keep each draft.\n\nSync them.");
});

it("changes and removes one pair, and is plain text again after the last", () => {
  const both = addReply(addReply("Go", first), second);
  const changed = changeReply(both, "2", { text: "Later." });
  expect(draftReplies(changed)).toEqual([first, { ...second, text: "Later." }]);
  expect(draftReplies(removeReply(changed, "1"))).toEqual([{ ...second, text: "Later." }]);
  expect(removeReply(removeReply(both, "1"), "2")).toBe("Go");
});

it("keeps the pairs while the message, a skill or an answer sheet changes", () => {
  let draft: PromptDraft = addReply("Go", first);
  draft = editDraft(draft, "", 0);
  expect(draftReplies(draft)).toEqual([first]);
  draft = editDraft(draft, "/re", 3);
  draft = chooseItem(draft, 3, { name: "review", kind: "skill" }).draft;
  expect(draftReplies(draft)).toEqual([first]);
  const sheet = {
    questions: [{ id: "Q1", options: [{ key: "A" }], screens: [] }],
  } as unknown as Sheet;
  draft = changeSheet(draft, "sheet", sheet, "Q1", { choices: ["A"], note: "" });
  expect(draftText(draft)).toContain("Q1: A");
  expect(draftReplies(draft)).toEqual([first]);
  draft = changeSheet(draft, "sheet", sheet, "Q1", { choices: [""], note: "" });
  expect(draftReplies(draft)).toEqual([first]);
});

it("drops the pairs once they are sent, and keeps them when something else was", () => {
  const draft = addReply("Go", first);
  const sent = renderPrompt(draft, "claude");
  expect(withoutSentDraft({ a: draft }, "a", sent)).toEqual({ a: "" });
  expect(withoutSentDraft({ a: draft }, "a", "Go")).toEqual({ a: draft });
});

it("restores the pairs of a draft without any text, and leaves out broken ones", () => {
  const data = new Map<string, string>();
  const storage: DraftStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
  const draft = addReply("", first);
  savePromptDrafts(null, { a: draft }, storage);
  expect(loadPromptDrafts(null, storage)).toEqual({ a: draft });
  savePromptDrafts("phone", { a: { text: "Go", skills: [], replies: [{ id: 1 }] } as never }, storage);
  expect(loadPromptDrafts("phone", storage)).toEqual({ a: "Go" });
});

it("takes out the pairs that were sent, and no others, when the text changed on the way", () => {
  const sent = { id: "1", quote: "Ship it", text: "Yes, but later." };
  const later = { id: "2", quote: "Ship it", text: "Yes" };
  const prompt = renderPrompt(addReply("Go", sent), "claude");
  const after = (...replies: (typeof sent)[]) =>
    withoutSentDraft({ a: { text: "Go on", skills: [], replies } }, "a", prompt).a;
  expect(after(sent, later)).toEqual({ text: "Go on", skills: [], replies: [later] });
  expect(after(sent)).toBe("Go on");
  const other = { a: { text: "Go on", skills: [], replies: [later] } };
  expect(withoutSentDraft(other, "a", prompt)).toBe(other);
});

it("keeps the indentation of a quote", () => {
  expect(renderPrompt(addReply("", { id: "1", quote: "    go()\nend", text: "Why?" }), "claude")).toBe(">     go()\n> end\n\nWhy?");
});

it("persists passage anchors and drops invalid ones on load", () => {
  const data = new Map<string, string>();
  const storage: DraftStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
  const anchored = {
    id: "1",
    quote: "Ship it now",
    text: "Not yet.",
    anchor: { messageId: "a", start: 20, end: 31 },
  };
  const draft = addReply("Free text", anchored);
  savePromptDrafts(null, { one: draft }, storage);
  expect(loadPromptDrafts(null, storage)).toEqual({ one: draft });

  // Invalid anchor (end <= start) drops only the anchor, preserving the reply and sibling entries.
  const validSibling = { id: "2", quote: "Other", text: "Keep me." };
  savePromptDrafts(
    "phone",
    {
      one: {
        text: "Free",
        skills: [],
        replies: [
          { ...anchored, anchor: { messageId: "a", start: 10, end: 10 } },
          validSibling,
        ],
      },
    },
    storage,
  );
  expect(loadPromptDrafts("phone", storage)).toEqual({
    one: {
      text: "Free",
      skills: [],
      replies: [{ id: "1", quote: "Ship it now", text: "Not yet." }, validSibling],
    },
  });
});

it("removes only the number of duplicate pairs that were actually sent", () => {
  const one = { id: "1", quote: "Ship it now", text: "Wait." };
  const two = { id: "2", quote: "Ship it now", text: "Wait." };
  const prompt = renderPrompt(addReply("Go", one), "claude");
  const after = withoutSentDraft({ a: { text: "Go on", skills: [], replies: [one, two] } }, "a", prompt);
  expect(draftReplies(after.a!)).toEqual([two]);
});

it("allows quoting a side answer without extra text while preserving existing draft", () => {
  const sideQuote = { id: "s1", quote: "Use a serialized write queue.", text: "", source: "side" as const };
  expect(isIncomplete(sideQuote)).toBe(false);
  const draft = addReply("Existing draft text", sideQuote);
  expect(renderPrompt(draft, "claude")).toBe("> Use a serialized write queue.\n\nExisting draft text");
  expect(renderPrompt(addReply("", sideQuote), "claude")).toBe("> Use a serialized write queue.");
});
