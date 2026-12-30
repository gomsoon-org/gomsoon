import { describe, expect, it } from "vitest";
import { ChatMessageSchema, type ChatToolCall } from "@gomsoon/protocol";
import { conversation, timelineSegments, workLabel } from "./conversation";

function msg(text: string, role = "assistant", toolCalls: ChatToolCall[] = [], id = role) {
  return ChatMessageSchema.parse({ id, text, role, timestamp: new Date().toISOString(), toolCalls });
}
const call: ChatToolCall = { id: "t", name: "commandExecution", status: "error", summary: "ls" };
const questions = "❓ **Q1** - **Hide names?**\n\n➡️ A [Mockup](https://example.org)\n\nQ2. Sort items?\n\nQ3. Proceed?";
function remaining(answer: string) {
  return [...conversation([msg(questions), msg(answer, "user")]).pending.values()].map(p => p.number);
}

describe("conversation", () => {
  it("folds progress but leaves the complete interview and final reply outside", () => {
    const progress = "Reading files";
    const before = progress + "\n\n" + questions;
    const reply = conversation([msg(before + "\n\nDone", "assistant", [
      { ...call, textOffset: progress.length }, { ...call, id: "t2", textOffset: before.length },
    ])]).replies.get("assistant")!;
    expect(reply.notes).toEqual([progress]);
    expect(reply.visible.map(p => p.text).join("")).toBe(questions + "\n\nDone");
    expect(reply.visible.filter(p => p.question)).toHaveLength(3);
  });

  it("keeps old transcripts without tool boundaries", () => {
    expect(conversation([msg("one\n\ntwo", "assistant", [call])]).replies.get("assistant")?.notes).toEqual([]);
  });

  it("clears only actual answers, not comments or missing answers", () => {
    expect(remaining("q1 A, Q3 B")).toEqual(["2"]);
    expect(remaining("Q1: B+C\nQ2: No answer — note: unsure\nQ3: A")).toEqual(["2"]);
    expect(remaining("Q1 What do you think?")).toHaveLength(3);
    expect(remaining("All A")).toEqual([]);
    expect(remaining("Yes")).toHaveLength(3);
  });

  it("clears earlier turns once a newer assistant reply moves on", () => {
    const movedOn = conversation([
      msg("## ❓ Q3. Which search scope?", "assistant", [], "a1"),
      msg("Let's split search results into tabs like an IDE.", "user", [], "u1"),
      msg("Q3 decided. Starting implementation now.", "assistant", [], "a2"),
    ]);
    expect(movedOn.pending.size).toBe(0);

    const nextQuestion = conversation([
      msg("## ❓ Q3. Which search scope?", "assistant", [], "a1"),
      msg("Will archived sessions hurt search performance?", "user", [], "u1"),
      msg("Indexing keeps it fast.\n\n## ❓ Q4. Include file search?", "assistant", [], "a2"),
    ]);
    expect([...nextQuestion.pending.values()].map(p => p.number)).toEqual(["4"]);
  });

  it("clears a single pending question on a natural-language answer, but not on a clarifying question", () => {
    const single = "## ❓ Q5-1. How far should semantic search go?";
    for (const answer of ["Only implement B; C is too much.", "Yes, confirmed.", "Go ahead and build it."]) {
      expect(conversation([msg(single), msg(answer, "user")]).pending.size).toBe(0);
    }
    for (const notAnswer of ["How does this work?", "no answer", "\uB2F5 \uC5C6\uC74C", "\uBCF4\uB958"]) {
      expect(conversation([msg(single), msg(notAnswer, "user")]).pending.size).toBe(1);
    }
  });

  it("recognizes localized answer sheets and comma-separated question numbers", () => {
    expect(remaining("Q1: \uC804\uBD80 B\nQ2: \uC124\uC815 A / B\nQ3: A")).toEqual([]);
    expect(remaining("Q1: B\nQ2: \uB2F5 \uC5C6\uC74C \u2014 note: unsure\nQ3: A")).toEqual(["2"]);
    expect(remaining("Q1: Desktop A / Mobile \uB2F5 \uC5C6\uC74C\nQ2: A\nQ3: A")).toEqual(["1"]);
    expect(remaining("q1,2 sounds good")).toEqual(["3"]);
  });

  it("ignores confirmed summary headings", () => {
    const summary = "## Q2. Active chat archiving — ✅ confirmed\n\n## Q4. Undo — \uD655\uC815";
    expect(conversation([msg(summary)]).pending.size).toBe(0);
  });

  it("recognizes unnumbered choices without treating examples as prompts", () => {
    for (const text of ["Should I deploy?", "Q: What do you prefer?", "Please choose one."]) {
      expect(conversation([msg(text)]).pending.size).toBe(1);
      expect(conversation([msg(text), msg("yes", "user")]).pending.size).toBe(0);
    }
    for (const text of ["Why did this happen?", "> Q1. Should we try?", "~~~\nQ2. proceed?\n~~~", "Q1: A"]) {
      expect(conversation([msg(text)]).pending.size).toBe(0);
    }
  });

  it("summarizes failures even during another command", () => {
    expect(workLabel([call, { ...call, status: "running" }], 0)).toEqual({
      text: "Running ls",
      summary: "Ran 2 commands",
      failed: 1,
    });
  });

  it("deduplicates file paths in read/edit summaries and excludes plan calls", () => {
    const calls = [
      { id: "1", name: "read_file", status: "done" as const, summary: "src/a.ts" },
      { id: "2", name: "read_file", status: "done" as const, summary: "src/a.ts" },
      { id: "3", name: "edit_file", status: "done" as const, summary: "src/b.ts" },
      { id: "4", name: "TodoWrite", status: "done" as const, summary: "plan" },
    ];
    expect(workLabel(calls, 0)).toEqual({
      text: "Read 1 file, edited 1 file",
      summary: "Read 1 file, edited 1 file",
      failed: 0,
    });
  });
});

it("keeps live commentary visible across tool calls", () => {
  const live = { ...msg("First\n\nSecond", "assistant", [{ ...call, textOffset: 5 }]), streaming: true };
  expect(conversation([live]).replies.get(live.id)?.visible.map(p => p.text).join("")).toBe(live.text);
});

it("starts a new visual segment at each steer without mutating the runtime reply", () => {
  const reply = { ...msg("old\n\nfirst\n\nlast", "assistant", [call, { ...call, id: "b" }]), streaming: true };
  const steer = (id: string, text: number, tools: number) => ({
    ...msg(id, "user", [], id), steerAt: { replyId: reply.id, text, tools },
  });
  const messages = [steer("one", 3, 1), steer("two", 10, 1), reply];
  const rows = timelineSegments(messages);
  expect(rows.map(r => r.text.trim())).toEqual(["old", "one", "first", "two", "last"]);
  expect(rows.map(r => r.toolCalls.length)).toEqual([1, 0, 0, 0, 1]);
  expect(rows.filter(r => r.streaming)).toHaveLength(1);
  expect(rows.at(-1)?.id).toBe(reply.id);
  expect(reply.text).toBe("old\n\nfirst\n\nlast");
  const tail = { ...reply, omitted: { textChars: 10, toolCalls: 1 }, text: "\n\nlast", toolCalls: [call] };
  expect(timelineSegments([...messages.slice(0, 2), tail]).map(r => r.text.trim())).toEqual(["one", "two", "last"]);
});

it("folds the earlier work on steer and keeps the new segment open", () => {
  const steer = { ...msg("adjust", "user"), steerAt: { replyId: "assistant", text: 5, tools: 1 } };
  const reply = { ...msg("First\n\nNext", "assistant", [call]), streaming: true };
  const rows = timelineSegments([steer, reply]);
  const { replies } = conversation(rows);
  expect(replies.get(rows[0]!.id)?.notes).toEqual(["First"]);
  expect(replies.get(reply.id)?.visible[0]?.text.trim()).toBe("Next");
});

it("reuses folded work across deltas and keeps partial thoughts in their own segment", () => {
  const steer = { ...msg("adjust", "user"), steerAt: { replyId: "assistant", text: 5, tools: 1, lastThoughtId: "gone" } };
  const reply = { ...msg("First", "assistant", [call]), streaming: true, thoughts: [{ id: "new", text: "next" }] };
  const rows = timelineSegments([steer, reply]);
  expect(rows.at(-1)?.thoughts).toEqual(reply.thoughts);
  expect(timelineSegments([steer, { ...reply, text: "First\n\nMore" }])[0]).toBe(rows[0]);
});

it("does not show a partial old block under the new prompt when a snapshot lags", () => {
  const steer = { ...msg("adjust", "user"), steerAt: { replyId: "assistant", text: 12, tools: 2 } };
  const reply = { ...msg("First", "assistant", [call]), streaming: true };
  expect(timelineSegments([steer, reply]).map(r => r.text)).toEqual(["First", "adjust", ""]);
});

it("keeps the shared plan on the live segment and skips empty rapid steers", () => {
  const steer = { ...msg("adjust", "user"), steerAt: { replyId: "assistant", text: 0, tools: 0 } };
  const plan = { entries: [{ content: "Read", status: "in_progress" as const }] };
  const reply = { ...msg("Next"), streaming: true, plan };
  const rows = timelineSegments([steer, { ...steer, id: "again" }, reply]);
  expect(rows.map(r => r.text)).toEqual(["adjust", "adjust", "Next"]);
  expect(rows.at(-1)?.plan).toBe(plan);
});
