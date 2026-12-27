import { describe, expect, it } from "vitest";
import { ChatMessageSchema, type ChatSessionProvider } from "@gomsoon/protocol";
import { heldAfterSend, isOutdated, providerSwitches, type HeldChoice } from "./provider-switch";

const say = (id: string, role: "user" | "assistant" | "system", provider?: ChatSessionProvider) =>
  ChatMessageSchema.parse({ id, role, text: id, timestamp: "2026-12-27T00:00:00.000Z", provider });

it("marks each move before the message that made it", () => {
  const moves = providerSwitches([
    say("u1", "user"),
    say("a1", "assistant"),
    say("u2", "user"),
    say("a2", "assistant", "claude"),
    say("u3", "user"),
    say("n1", "system"),
    say("a3", "assistant", "codex"),
    say("u4", "user"),
    say("a4", "assistant", "codex"),
    say("a5", "assistant", "claude"),
  ]);
  expect([...moves]).toEqual([
    ["u3", { from: "claude", to: "codex" }],
    ["a5", { from: "codex", to: "claude" }],
  ]);
});

describe("a choice that waits for the next message", () => {
  const held: HeldChoice = { provider: "codex", mode: "full", seen: { provider: "claude", mode: "auto" } };

  it("does not outlive a change made on another device", () => {
    expect(isOutdated(held, { provider: "claude", mode: "auto" })).toBe(false);
    expect(isOutdated(held, { provider: "claude", mode: "plan" })).toBe(true);
    // The other device moved the chat to the same AI, with less access than was picked here.
    expect(isOutdated(held, { provider: "codex", mode: "plan" })).toBe(true);
  });

  it("goes with its message, and a newer one gets the permission that fits the chat after it", () => {
    const now = { provider: "codex", mode: "plan" } as const;
    const fitting = () => "plan" as const;
    expect(heldAfterSend(held, held, now, fitting)).toBeNull();
    const newer: HeldChoice = { provider: "gemini", mode: "auto", seen: held.seen };
    expect(heldAfterSend(held, newer, now, fitting)).toEqual({ provider: "gemini", mode: "plan", seen: now });
    expect(heldAfterSend(held, { ...newer, modePicked: true }, now, fitting)?.mode).toBe("auto");
    expect(heldAfterSend(null, { provider: "codex", model: "x", seen: now }, now, fitting)?.mode).toBeUndefined();
  });
});
