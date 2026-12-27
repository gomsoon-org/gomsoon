import { describe, expect, it } from "vitest";
import { ChatMessageSchema, type ChatToolCall } from "@gomsoon/protocol";
import { conversation, workLabel } from "./conversation";

function msg(text: string, role = "assistant", toolCalls: ChatToolCall[] = []) {
  return ChatMessageSchema.parse({ id: role, text, role, timestamp: new Date().toISOString(), toolCalls });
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
    expect(workLabel([call, { ...call, status: "running" }], 0)).toEqual({ text: "Running command · 2 total", failed: 1 });
  });
});
