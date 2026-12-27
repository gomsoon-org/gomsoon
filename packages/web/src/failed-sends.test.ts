import { chooseItem } from "./components/prompt-choices";
import type { ChatSessionState } from "@gomsoon/protocol";
import { describe, expect, it } from "vitest";
import { FailedSends, withoutSentDraft } from "./failed-sends";

const input = { prompt: "Fix it", mode: "auto", model: null };

describe("FailedSends", () => {
  it("reuses the ID for the same input in the same chat, whatever happens in other chats", () => {
    const sends = new FailedSends();
    const id = sends.requestId("a", input);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    sends.failed("a", input, id);
    sends.failed("b", input, sends.requestId("b", input));
    sends.succeeded("b");
    expect(sends.requestId("a", input)).toBe(id);
    expect(sends.requestId("a", { ...input, prompt: "Other" })).not.toBe(id);
    sends.succeeded("a");
    expect(sends.requestId("a", input)).not.toBe(id);
  });

  it("forgets a send the daemon did record, so sending the text again starts a new turn", () => {
    const sends = new FailedSends();
    const id = sends.requestId("a", input);
    sends.failed("a", input, id);
    const chat = (messageId: string) =>
      ({ sessionId: "a", messages: [{ id: messageId }] }) as unknown as ChatSessionState;
    expect(sends.takeRecorded(chat("msg-other"))).toBeNull();
    expect(sends.takeRecorded(chat(`msg-${id}`))).toBe("Fix it");
    expect(sends.requestId("a", input)).not.toBe(id);
  });
});

it("reuses the ID when a failed follow-up is retried the other way", () => {
  const sends = new FailedSends();
  const steered = { prompt: "and the docs", behavior: "steer" };
  const id = sends.requestId("a", steered);
  sends.failed("a", steered, id);
  expect(sends.requestId("a", { ...steered, behavior: "queue" })).toBe(id);
});

it("counts a follow-up that was queued, or sent on from the queue, as arrived", () => {
  for (const recorded of [
    (id: string) => ({ queue: [{ id, prompt: "Fix it" }] }),
    (id: string) => ({ followUpReceipts: [id] }),
  ]) {
    const sends = new FailedSends();
    const id = sends.requestId("a", input);
    sends.failed("a", input, id);
    const chat = { sessionId: "a", messages: [], ...recorded(id) } as unknown as ChatSessionState;
    expect(sends.takeRecorded(chat)).toBe("Fix it");
  }
});

describe("withoutSentDraft", () => {
  it("empties the box only while it still holds what was sent", () => {
    expect(withoutSentDraft({ a: "go ", b: "go" }, "a", "go")).toEqual({ a: "", b: "go" });
    const typed = { a: "go, and then the next thing" };
    expect(withoutSentDraft(typed, "a", "go")).toBe(typed);
  });
});

it("clears only the inline draft sent with the current provider's syntax", () => {
  const drafts = { a: chooseItem("/re high\nCheck it", 3, { name: "review", kind: "skill" }).draft };
  expect(withoutSentDraft(drafts, "a", "$review high\nCheck it", "codex")).toEqual({ a: "" });
  expect(withoutSentDraft(drafts, "a", "$review high\nCheck it", "claude")).toBe(drafts);
  expect(withoutSentDraft(drafts, "a", "/review high\nCheck it", "claude")).toEqual({ a: "" });
});
