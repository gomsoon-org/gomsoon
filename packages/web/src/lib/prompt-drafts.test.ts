import { describe, expect, it } from "vitest";
import {
  MAX_STORED_PROMPT_DRAFTS,
  loadPendingDraft,
  loadPromptDrafts,
  savePendingDraft,
  savePromptDrafts,
  type DraftStorage,
} from "./prompt-drafts";
import type { PendingChatDraft } from "./pending-draft";
import type { PromptDraft } from "../components/prompt-choices";

function memoryStorage(options?: { maxBytes?: number; failGet?: boolean; failSet?: boolean }): DraftStorage & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key) {
      if (options?.failGet) throw new Error("storage read blocked");
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      if (options?.failSet) throw new Error("storage write blocked");
      if (options?.maxBytes !== undefined && value.length > options.maxBytes) {
        throw new Error("QuotaExceededError");
      }
      data.set(key, value);
    },
    removeItem(key) {
      if (options?.failSet) throw new Error("storage remove blocked");
      data.delete(key);
    },
  };
}

describe("prompt-drafts storage", () => {
  it("persists and restores string and skill-pick drafts per session", () => {
    const storage = memoryStorage();
    const skillDraft: PromptDraft = {
      text: "/rigor-dev check this",
      skills: [{ start: 0, name: "rigor-dev" }],
    };
    savePromptDrafts(null, { "sess-1": "hello world", "sess-2": skillDraft }, storage);

    expect(loadPromptDrafts(null, storage)).toEqual({
      "sess-1": "hello world",
      "sess-2": skillDraft,
    });
  });

  it("isolates drafts by hostKey so local and remote hosts never mix", () => {
    const storage = memoryStorage();
    savePromptDrafts(null, { "sess-1": "local draft" }, storage);
    savePromptDrafts("mac-remote-1", { "sess-1": "remote draft" }, storage);

    expect(loadPromptDrafts(null, storage)).toEqual({ "sess-1": "local draft" });
    expect(loadPromptDrafts("mac-remote-1", storage)).toEqual({ "sess-1": "remote draft" });
    expect(loadPromptDrafts("mac-remote-2", storage)).toEqual({});
  });

  it("removes empty drafts and deletes storage key when no drafts remain", () => {
    const storage = memoryStorage();
    savePromptDrafts(null, { "sess-1": "first", "sess-2": "second" }, storage);
    savePromptDrafts(null, { "sess-1": "", "sess-2": "second" }, storage);

    expect(loadPromptDrafts(null, storage)).toEqual({ "sess-2": "second" });

    savePromptDrafts(null, { "sess-2": "" }, storage);
    expect(loadPromptDrafts(null, storage)).toEqual({});
    expect(storage.data.size).toBe(0);
  });

  it("caps stored drafts at MAX_STORED_PROMPT_DRAFTS keeping the most recently updated", () => {
    const storage = memoryStorage();
    let tick = 1000;
    const now = () => ++tick;
    const drafts: Record<string, PromptDraft> = {};

    for (let i = 0; i < MAX_STORED_PROMPT_DRAFTS + 5; i++) {
      drafts[`sess-${i}`] = `draft ${i}`;
      savePromptDrafts(null, drafts, storage, now);
    }

    const loaded = loadPromptDrafts(null, storage);
    expect(Object.keys(loaded)).toHaveLength(MAX_STORED_PROMPT_DRAFTS);
    // Oldest 5 entries (sess-0..sess-4) evicted, newest kept.
    expect(loaded["sess-0"]).toBeUndefined();
    expect(loaded["sess-4"]).toBeUndefined();
    expect(loaded["sess-5"]).toBe("draft 5");
    expect(loaded[`sess-${MAX_STORED_PROMPT_DRAFTS + 4}`]).toBe(
      `draft ${MAX_STORED_PROMPT_DRAFTS + 4}`,
    );
  });

  it("trims oldest entries when hitting storage quota instead of throwing", () => {
    const storage = memoryStorage({ maxBytes: 450 });
    let tick = 1000;
    const now = () => ++tick;
    const drafts: Record<string, PromptDraft> = {};
    for (let i = 0; i < 10; i++) {
      drafts[`sess-${i}`] = `draft-${i}-` + "x".repeat(40);
      savePromptDrafts(null, drafts, storage, now);
    }

    const loaded = loadPromptDrafts(null, storage);
    expect(Object.keys(loaded).length).toBeGreaterThan(0);
    expect(loaded["sess-9"]).toBe(drafts["sess-9"]);
  });

  it("handles corrupted JSON, invalid shapes, and unavailable storage gracefully", () => {
    const broken = memoryStorage();
    broken.data.set("gomsoon.promptDrafts.v1.local", "{not json");
    expect(loadPromptDrafts(null, broken)).toEqual({});

    broken.data.set(
      "gomsoon.promptDrafts.v1.local",
      JSON.stringify({
        v: 1,
        entries: {
          valid: { draft: "ok", updatedAt: 10 },
          badSkill: { draft: { text: "/foo", skills: [{ start: -1, name: 123 }] }, updatedAt: 11 },
          outOfBoundsSkill: { draft: { text: "/foo", skills: [{ start: 1, name: "toolong" }] }, updatedAt: 11 },
          unsortedSkill: {
            draft: {
              text: "/a /b",
              skills: [
                { start: 3, name: "b" },
                { start: 0, name: "a" },
              ],
            },
            updatedAt: 11,
          },
          empty: { draft: "", updatedAt: 12 },
          wrongType: { draft: 42, updatedAt: 13 },
        },
      }),
    );
    expect(loadPromptDrafts(null, broken)).toEqual({ valid: "ok" });

    const blocked = memoryStorage({ failGet: true, failSet: true });
    expect(() => savePromptDrafts(null, { a: "hello" }, blocked)).not.toThrow();
    expect(loadPromptDrafts(null, blocked)).toEqual({});
  });
});

describe("pending new-chat draft storage", () => {
  const sample: PendingChatDraft = {
    key: "draft:ws-1:worktree",
    workspaceId: "ws-1",
    newWorktreeOnSend: true,
    provider: "antigravity",
    model: "gemini-3-pro",
    reasoningEffort: "medium",
    mode: "full",
  };

  it("persists, restores, isolates by hostKey, and clears active pendingDraft", () => {
    const storage = memoryStorage();
    savePendingDraft(null, sample, storage);
    expect(loadPendingDraft(null, storage)).toEqual(sample);
    expect(loadPendingDraft("remote-1", storage)).toBeNull();

    savePendingDraft(null, null, storage);
    expect(loadPendingDraft(null, storage)).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it("supports recents pendingDraft with null workspaceId and rejects malformed records", () => {
    const storage = memoryStorage();
    const recents: PendingChatDraft = {
      key: "draft:recents:folder",
      workspaceId: null,
      provider: "claude",
    };
    savePendingDraft(null, recents, storage);
    expect(loadPendingDraft(null, storage)).toEqual(recents);

    storage.data.set(
      "gomsoon.pendingDraft.v1.local",
      JSON.stringify({ key: "", workspaceId: 123, provider: "claude" }),
    );
    expect(loadPendingDraft(null, storage)).toBeNull();
  });
});
