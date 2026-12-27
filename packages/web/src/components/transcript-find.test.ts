import type { ChatMessage } from "@gomsoon/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  createTranscriptRegistry,
  currentMatch,
  findMatches,
  olderToLoad,
  stepMatch,
  type TranscriptSource,
} from "./transcript-find";

const message = (id: string, text: string): ChatMessage => ({
  id,
  role: "user",
  text,
  timestamp: "2026-12-23T10:00:00.000Z",
  streaming: false,
  toolCalls: [],
});

const source = (overrides: Partial<TranscriptSource> = {}): TranscriptSource => ({
  sessionId: "s1",
  messages: [message("m2", "two"), message("m3", "three")],
  hasOlderMessages: true,
  loading: false,
  surface: null,
  loadOlder: async () => undefined,
  reveal: () => () => undefined,
  ...overrides,
});

const chat = [message("a", "Deploy the Relay"), message("b", "nothing"), message("c", "relay again")];

describe("matches in a chat", () => {
  it("finds messages in chat order, whatever the case", () => {
    expect(findMatches(chat, " RELAY ")).toEqual(["a", "c"]);
    expect(findMatches(chat, "absent")).toEqual([]);
    expect(findMatches(chat, "   ")).toEqual([]);
  });

  it("keeps the message a search result points at, even when its text differs", () => {
    expect(findMatches(chat, "relay", "b")).toEqual(["a", "b", "c"]);
    expect(findMatches(chat, "relay", "not-loaded")).toEqual(["a", "c"]);
  });

  it("reads a query as the search over all chats does", () => {
    expect(findMatches(chat, "relay deploy")).toEqual(["a"]);
    expect(findMatches(chat, '"relay again"')).toEqual(["c"]);
    expect(findMatches(chat, "relay -deploy")).toEqual(["c"]);
    expect(findMatches(chat, "project:x relay")).toEqual(["a", "c"]);
    expect(findMatches(chat, "from:ai relay")).toEqual([]);
    expect(findMatches(chat, "before:2026-12-23 relay")).toEqual([]);
    // Filters alone say nothing about which text to find.
    expect(findMatches(chat, "from:me")).toEqual([]);
  });

  it("starts at the newest match and stays there when older ones arrive", () => {
    expect(currentMatch(["b", "c"], null, null, false)).toBe("c");
    expect(currentMatch(["a", "b", "c"], "b", null, false)).toBe("b");
    expect(currentMatch([], null, null, false)).toBeNull();
  });

  it("waits for the exact message while older pages may still hold it", () => {
    expect(currentMatch(["c"], "a", "a", false)).toBeNull();
    expect(currentMatch(["a", "c"], "a", "a", false)).toBe("a");
    // It is gone, for example after a rewind.
    expect(currentMatch(["c"], "a", "a", true)).toBe("c");
  });

  it("moves to newer and older matches and wraps around", () => {
    expect(stepMatch(["a", "b", "c"], "b", 1)).toBe("c");
    expect(stepMatch(["a", "b", "c"], "b", -1)).toBe("a");
    expect(stepMatch(["a", "b", "c"], "c", 1)).toBe("a");
    expect(stepMatch(["a", "b", "c"], "a", -1)).toBe("c");
    expect(stepMatch(["a", "b"], null, -1)).toBe("b");
    expect(stepMatch([], null, 1)).toBeNull();
  });
});

describe("loading older pages for a search", () => {
  it("asks once for each front of the chat", () => {
    const first = olderToLoad(source(), true, null);
    expect(first).not.toBeNull();
    expect(olderToLoad(source(), true, first)).toBeNull();
    const longer = source({ messages: [message("m1", "one"), message("m2", "two")] });
    expect(olderToLoad(longer, true, first)).not.toBeNull();
  });

  it("does not ask without a search, during loading, or at the start of the chat", () => {
    expect(olderToLoad(source(), false, null)).toBeNull();
    expect(olderToLoad(source({ loading: true }), true, null)).toBeNull();
    expect(olderToLoad(source({ hasOlderMessages: false }), true, null)).toBeNull();
  });
});

describe("the mounted transcripts", () => {
  it("tells listeners about the chat on screen and forgets it when it leaves", () => {
    const registry = createTranscriptRegistry();
    const listener = vi.fn();
    const unsubscribe = registry.subscribe(listener);
    const shown = source();
    registry.publish(shown);
    expect(registry.get("s1")).toBe(shown);
    expect(registry.get("s2")).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
    registry.remove("s1", shown.reveal);
    expect(registry.get("s1")).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    registry.publish(shown);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer view of a chat when the old one unmounts", () => {
    const registry = createTranscriptRegistry();
    const old = source();
    const next = source({ reveal: () => () => undefined });
    registry.publish(old);
    registry.publish(next);
    registry.remove("s1", old.reveal);
    expect(registry.get("s1")).toBe(next);
  });
});
