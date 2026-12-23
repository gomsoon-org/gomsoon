import { describe, expect, it } from "vitest";
import type { ModelDescriptor } from "@gomsoon/protocol";
import { newChatSettings, rememberChoice } from "./chat-preferences";

function memoryStorage(initial?: string) {
  const data = new Map<string, string>(initial ? [["gomsoon.chatPreferences", initial]] : []);
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

const model = (id: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor => ({
  id,
  label: id,
  provider: "codex",
  isDefault: false,
  supportsReasoningEffort: true,
  reasoningLevels: ["low", "high"],
  defaultReasoningLevel: "low",
  ...extra,
});
const catalog = [model("big", { isDefault: true }), model("small", { reasoningLevels: ["low"] })];

describe("chat preferences", () => {
  it("starts a new chat in auto with the CLI's own model when nothing was chosen", () => {
    expect(newChatSettings("codex", catalog, memoryStorage())).toEqual({ mode: "auto" });
  });

  it("gives a new chat the last choice for its provider only", () => {
    const storage = memoryStorage();
    rememberChoice("codex", { model: "big", reasoningEffort: "high" }, storage);
    rememberChoice("codex", { mode: "full" }, storage);
    expect(newChatSettings("codex", catalog, storage)).toEqual({
      mode: "full",
      model: "big",
      reasoningEffort: "high",
    });
    expect(newChatSettings("claude", catalog, storage)).toEqual({ mode: "auto" });
  });

  it("forgets the effort when the CLI's default takes its place", () => {
    const storage = memoryStorage();
    rememberChoice("codex", { model: "big", reasoningEffort: "high" }, storage);
    rememberChoice("codex", { reasoningEffort: null }, storage);
    expect(newChatSettings("codex", catalog, storage)).toEqual({ mode: "auto", model: "big" });
  });

  it("applies an effort chosen without a model to the default model", () => {
    const storage = memoryStorage();
    rememberChoice("codex", { reasoningEffort: "high" }, storage);
    expect(newChatSettings("codex", catalog, storage)).toEqual({ mode: "auto", reasoningEffort: "high" });
  });

  it("leaves out a model or effort the CLI list does not offer now", () => {
    const storage = memoryStorage();
    rememberChoice("codex", { model: "small", reasoningEffort: "high" }, storage);
    expect(newChatSettings("codex", catalog, storage)).toEqual({ mode: "auto", model: "small" });
    rememberChoice("codex", { model: "retired", reasoningEffort: "low" }, storage);
    expect(newChatSettings("codex", catalog, storage)).toEqual({ mode: "auto", reasoningEffort: "low" });
    expect(newChatSettings("codex", [], storage)).toEqual({ mode: "auto" });
  });

  it("never gives a provider a mode it does not have, and survives bad stored data", () => {
    const stored = JSON.stringify({ claude: { mode: "full" }, codex: { mode: "root" } });
    expect(newChatSettings("claude", catalog, memoryStorage(stored))).toEqual({ mode: "auto" });
    expect(newChatSettings("codex", catalog, memoryStorage(stored))).toEqual({ mode: "auto" });
    expect(newChatSettings("codex", catalog, memoryStorage("not json"))).toEqual({ mode: "auto" });
    const refuses = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => rememberChoice("codex", { mode: "ask" }, refuses)).not.toThrow();
    expect(newChatSettings("codex", catalog, refuses)).toEqual({ mode: "auto" });
  });
});
