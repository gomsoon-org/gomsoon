import { expect, it } from "vitest";
import { draftText, editDraft, type PromptDraft } from "../components/prompt-choices";
import { withoutSentDraft } from "../failed-sends";
import { loadPromptDrafts, savePromptDrafts } from "./prompt-drafts";
import { changeSheet, normalizeSheet, sheetValues } from "./sheet-draft";
import type { Sheet } from "./sheet";

const sheet: Sheet = {
  title: "Review",
  questions: ["Q1", "Q2"].map((id) => ({
    id,
    title: id,
    body: "",
    recommendation: "",
    screens: [],
    options: ["A", "B"].map((key) => ({ key, label: key, description: "" })),
  })),
};
const set = (draft: PromptDraft, choice: string, note = "", origin = "first", id = "Q1") =>
  changeSheet(draft, origin, sheet, id, { choices: [choice], note });
it("binds identical question labels by origin, preserves manual text and skills", () => {
  let draft = set({ text: "/check Q1: A", skills: [{ start: 0, name: "check" }] }, "A");
  draft = set(draft, "A", "", "second");
  draft = set(draft, "B", "late");
  expect(draftText(draft)).toBe("/check Q1: A\nQ1: B\nNote: late\nQ1: A");
  expect(set(draft, "")).toMatchObject({
    text: "/check Q1: A\nQ1: A",
    skills: [{ start: 0, name: "check" }],
  });
  expect(sheetValues(set(draft, ""), "second").Q1.choices).toEqual(["A"]);
});
it("mirrors manual edits, moves a custom answer after an existing note and preserves trailing edits", () => {
  let draft = set("test", "A", "later");
  draft = editDraft(draft, "test\nQ1: B\nNote: later", 10);
  expect(sheetValues(draft, "first").Q1.choices).toEqual(["B"]);
  draft = editDraft(draft, "test\nQ1: Sunday\nNote: later", 15);
  expect(draftText(normalizeSheet(draft))).toBe("test\nQ1: Note: later\nSunday");
  draft = editDraft(draft, draftText(draft) + "\nelse", draftText(draft).length + 5);
  expect(draftText(set(draft, "A"))).toBe("test\nQ1: A\nelse");
});
it("round trips storage per host and only requeues a deliberately revised answer", () => {
  const data = new Map<string, string>();
  const store = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
  };
  const draft = set("", "B", "late");
  savePromptDrafts("mac", { chat: draft }, store);
  expect(loadPromptDrafts("other", store)).toEqual({});
  const loaded = loadPromptDrafts("mac", store);
  expect(loaded.chat).toEqual(draft);
  const sent = withoutSentDraft(loaded, "chat", draftText(draft));
  expect(draftText(sent.chat)).toBe("");
  expect(sheetValues(sent.chat, "first").Q1.sent).toBe(true);
  const next = set(sent.chat, "A", "", "first", "Q2");
  expect(draftText(next)).toBe("Q2: A");
  expect(draftText(set(next, "A", "late"))).toBe("Q2: A\nQ1: A\nNote: late");
});
it("retains labels containing spaces and separators", () => {
  const screens = ["Mac", "Mac · compact"].map((name) => ({ name, images: {}, pick: true }));
  const grouped = { ...sheet, questions: [{ ...sheet.questions[0], screens }] };
  const value = { choices: ["A", "B"], note: "done" };
  const draft = changeSheet("", "first", grouped, "Q1", value);
  expect(sheetValues(draft, "first").Q1).toEqual(value);
});
