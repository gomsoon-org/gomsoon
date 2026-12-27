import { describe, expect, it } from "vitest";
import { asFollowUp, composerKey, sendShortcuts, type ComposerKeyPress } from "./follow-ups";

const press = (held: Partial<ComposerKeyPress> = {}): ComposerKeyPress => ({
  key: "Enter",
  keyCode: 13,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  ...held,
});

describe("composerKey", () => {
  it("keeps Enter in the mobile draft regardless of desktop send shortcuts", () => {
    expect(composerKey(press(), "enter", true)).toBe("newline");
    expect(composerKey(press({ ctrlKey: true }), "modEnter", true)).toBe("newline");
    expect(composerKey(press({ isComposing: true }), "enter", true)).toBeNull();
  });

  it("sends with Enter and breaks the line with Shift or Alt", () => {
    expect(composerKey(press(), "enter")).toBe("default");
    expect(composerKey(press({ metaKey: true }), "enter")).toBe("opposite");
    expect(composerKey(press({ ctrlKey: true }), "enter")).toBe("opposite");
    expect(composerKey(press({ shiftKey: true }), "enter")).toBe("newline");
    expect(composerKey(press({ altKey: true }), "enter")).toBe("newline");
  });

  it("breaks the line with Enter when Mod+Enter is the send key", () => {
    expect(composerKey(press(), "modEnter")).toBe("newline");
    expect(composerKey(press({ shiftKey: true }), "modEnter")).toBe("newline");
    expect(composerKey(press({ altKey: true }), "modEnter")).toBe("newline");
    expect(composerKey(press({ metaKey: true }), "modEnter")).toBe("default");
    expect(composerKey(press({ ctrlKey: true }), "modEnter")).toBe("default");
    expect(composerKey(press({ metaKey: true, altKey: true }), "modEnter")).toBe("opposite");
  });

  it("leaves the Enter of an input method alone", () => {
    expect(composerKey(press({ isComposing: true }), "enter")).toBeNull();
    expect(composerKey(press({ keyCode: 229 }), "enter")).toBeNull();
    expect(composerKey(press({ isComposing: true, metaKey: true }), "modEnter")).toBeNull();
    expect(composerKey(press({ key: "a" }), "enter")).toBeNull();
  });
});

it("names the keys as the keyboard has them", () => {
  expect(sendShortcuts("enter", true)).toEqual({
    default: "↩",
    opposite: "⌘↩",
    newline: "⇧↩ or ⌥↩",
  });
  expect(sendShortcuts("modEnter", true)).toEqual({ default: "⌘↩", opposite: "⌥⌘↩", newline: "↩" });
  expect(sendShortcuts("modEnter", false)).toEqual({
    default: "Ctrl+Enter",
    opposite: "Ctrl+Alt+Enter",
    newline: "Enter",
  });
});

describe("asFollowUp", () => {
  const turn = {
    prompt: "also the tests",
    seen: { provider: "codex" as const, mode: "full" as const },
    provider: "codex" as const,
    mode: "full" as const,
    model: "m",
    reasoningEffort: "high",
    attachmentIds: ["f1"],
  };
  const chat = { provider: "claude" as const, mode: "auto" as const };

  it("leaves a message to an idle chat as it is", () => {
    expect(asFollowUp(turn, { ...chat, status: "idle" }, "queue")).toBe(turn);
    expect(asFollowUp(turn, { ...chat, status: "error" }, "queue")).toBe(turn);
  });

  it("sends no AI, model or permission to a reply that is under way", () => {
    for (const status of ["running", "waiting_permission"] as const) {
      expect(asFollowUp(turn, { ...chat, status }, "queue")).toEqual({
        prompt: "also the tests",
        seen: chat,
        attachmentIds: ["f1"],
        behavior: "queue",
      });
    }
  });

  it("keeps a move to another AI while the chat waits for quota", () => {
    expect(asFollowUp(turn, { ...chat, status: "waiting_for_quota" }, "steer")).toEqual({
      ...turn,
      behavior: "steer",
    });
  });
});
