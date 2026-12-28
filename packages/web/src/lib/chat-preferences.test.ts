import { describe, expect, it } from "vitest";
import { ProviderCatalogSnapshotSchema, accessModesFor, type ChatSessionProvider } from "@gomsoon/protocol";
import {
  modeAfterSwitch,
  newChatSettings,
  rememberChoice,
  rememberedEffort,
  rememberedProvider,
  rememberProvider,
} from "./chat-preferences";

function memoryStorage(initial?: string) {
  const data = new Map<string, string>(initial ? [["gomsoon.chatPreferences", initial]] : []);
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

const catalog = (provider: ChatSessionProvider, models: object[] = MODELS) =>
  ProviderCatalogSnapshotSchema.parse({
    provider,
    enabled: true,
    available: true,
    binaryPath: "/bin/x",
    models: models.map((m) => ({ provider, ...m })),
    discoveredAt: "2026-12-27T00:00:00.000Z",
    accessModes: accessModesFor(provider),
  });
const MODELS = [
  { id: "big", label: "Big", isDefault: true, reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" },
  { id: "small", label: "Small", reasoningLevels: ["low"], defaultReasoningLevel: "low" },
];

describe("chat preferences", () => {
  it("starts with what the CLI itself starts with", () => {
    const start = (provider: ChatSessionProvider) => newChatSettings(provider, catalog(provider), memoryStorage());
    expect(start("codex")).toEqual({ mode: "edits", model: "big", reasoningEffort: "low" });
    expect(start("claude").mode).toBe("review");
    expect(start("antigravity")).toEqual({ mode: "ask", model: "big-low" });
    // Until the CLI has reported anything, the daemon decides.
    expect(newChatSettings("codex", undefined, memoryStorage())).toEqual({});
  });

  it("gives a new chat the last choice for its provider only", () => {
    const storage = memoryStorage();
    rememberChoice("codex", { model: "big", reasoningEffort: "high" }, storage);
    rememberChoice("codex", { mode: "full" }, storage);
    expect(newChatSettings("codex", catalog("codex"), storage)).toEqual({ mode: "full", model: "big", reasoningEffort: "high" });
    expect(newChatSettings("claude", catalog("claude"), storage)).toEqual({ mode: "review", model: "big", reasoningEffort: "low" });
    expect(rememberedEffort("codex", catalog("codex"), storage)).toBe("high");
  });

  it("goes back to the default for a model or effort the CLI does not offer now", () => {
    const storage = memoryStorage();
    rememberChoice("codex", { model: "small", reasoningEffort: "high" }, storage);
    expect(newChatSettings("codex", catalog("codex"), storage)).toMatchObject({ model: "small", reasoningEffort: "low" });
    rememberChoice("codex", { model: "retired" }, storage);
    expect(newChatSettings("codex", catalog("codex"), storage)).toMatchObject({ model: "big", reasoningEffort: "low" });
    expect(newChatSettings("codex", catalog("codex", []), storage)).toEqual({ mode: "edits" });
  });

  it("starts a Claude model without auto mode in manual", () => {
    const old = catalog("claude", [{ id: "old", label: "Old", isDefault: true, supportsAutoMode: false }]);
    expect(newChatSettings("claude", old, memoryStorage())).toEqual({ mode: "ask", model: "old" });
  });

  it("does not carry over a mode saved when it had another name", () => {
    const storage = memoryStorage(JSON.stringify({ claude: { mode: "auto", model: "small" } }));
    expect(newChatSettings("claude", catalog("claude"), storage)).toMatchObject({ mode: "review", model: "small" });
  });

  it("holds a switch to what the chat allows, with the mode last used there", () => {
    const storage = memoryStorage();
    rememberChoice("codex", { mode: "full" }, storage);
    const modes = ["edits", "review", "full", "plan"] as const;
    expect(modeAfterSwitch("codex", modes, "auto", storage)).toBe("review");
    expect(modeAfterSwitch("codex", modes, "full", storage)).toBe("full");
  });

  it("remembers the provider new chats start with", () => {
    const storage = memoryStorage();
    expect(rememberedProvider(storage)).toBe("claude");
    rememberProvider("codex", storage);
    expect(rememberedProvider(storage)).toBe("codex");
    rememberProvider("custom-cli", storage);
    expect(rememberedProvider(storage)).toBe("custom-cli");
    storage.setItem("gomsoon.chatProvider", "bad id");
    expect(rememberedProvider(storage)).toBe("claude");
  });

  it("survives bad stored data and blocked storage", () => {
    const stored = JSON.stringify({ claude: { permission: "full" }, codex: { permission: "root", model: 7 } });
    expect(newChatSettings("claude", catalog("claude"), memoryStorage(stored)).mode).toBe("review");
    expect(newChatSettings("codex", catalog("codex"), memoryStorage(stored)).mode).toBe("edits");
    expect(newChatSettings("codex", catalog("codex"), memoryStorage("not json")).mode).toBe("edits");
    const blocked = () => {
      throw new Error("blocked");
    };
    const refuses = { getItem: blocked, setItem: blocked };
    expect(() => rememberChoice("codex", { mode: "ask" }, refuses)).not.toThrow();
    expect(() => rememberProvider("codex", refuses)).not.toThrow();
    expect(newChatSettings("codex", catalog("codex"), refuses).mode).toBe("edits");
  });
});
