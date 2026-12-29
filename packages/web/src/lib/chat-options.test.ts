import { describe, expect, it } from "vitest";
import {
  ACCESS_RANK,
  CHAT_PROVIDER_IDS,
  PermissionModeSchema,
  ProviderCatalogSnapshotSchema,
  accessModesFor,
  type ChatSessionProvider,
  type ModelDescriptor,
  type ProviderCatalogSnapshot,
} from "@gomsoon/protocol";
import {
  changeModel,
  isUnrestricted,
  modeChoices,
  modeText,
  pickedModel,
  startMode,
  switchMode,
  turnModel,
  usedMode,
} from "./chat-options";

const model = (id: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor => ({
  id,
  label: id.toUpperCase(),
  provider: "codex",
  isDefault: false,
  supportsReasoningEffort: false,
  reasoningLevels: [],
  ...extra,
});
const snapshot = (provider: ChatSessionProvider, reports = true): ProviderCatalogSnapshot =>
  ProviderCatalogSnapshotSchema.parse({
    provider,
    enabled: true,
    available: true,
    binaryPath: "/bin/x",
    models: [],
    discoveredAt: "2026-12-27T00:00:00.000Z",
    ...(reports ? { accessModes: accessModesFor(provider) } : {}),
  });

const codex = [
  model("small", { reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" }),
  model("big", { isDefault: true, reasoningLevels: ["medium", "max"], defaultReasoningLevel: "medium" }),
];
const agy = [
  model("neon", { isDefault: true, reasoningLevels: ["low", "high"], defaultReasoningLevel: "high" }),
  model("orchestrator"),
];

describe("the model and effort a chat shows and sends", () => {
  it("names the CLI's own default when nothing was chosen, and sends what it names", () => {
    expect(pickedModel("codex", codex, {})).toMatchObject({ label: "BIG", efforts: ["medium", "max"], effort: "medium" });
    expect(turnModel("codex", codex, {})).toEqual({ model: "big", reasoningEffort: "medium" });
    // A list that marks none starts with its first.
    expect(turnModel("claude", [model("a"), model("b")], {})).toEqual({ model: "a", reasoningEffort: null });
  });

  it("goes back to the default when the CLI no longer lists the chosen model", () => {
    expect(pickedModel("codex", codex, { model: "gone", effort: "max" })).toMatchObject({ label: "BIG", effort: "medium" });
    expect(turnModel("codex", codex, { model: "gone", effort: "max" })).toEqual({ model: "big", reasoningEffort: "medium" });
  });

  it("keeps the saved wire value during an incomplete discovery", () => {
    const partial = { ...model("small"), effortDiscoveryFailed: true };
    expect(changeModel("opencode", partial, "deep_v2", "small").reasoningEffort).toBe("deep_v2");
    expect(changeModel("opencode", partial, "deep_v2", "other").reasoningEffort).toBeNull();
    expect(turnModel("opencode", [partial], { model: "small", effort: "deep_v2" }))
      .toEqual({ model: "small", reasoningEffort: "deep_v2" });
  });

  it("offers only the levels the model has", () => {
    expect(pickedModel("codex", codex, { model: "small", effort: "max" }).effort).toBe("low");
    expect(pickedModel("codex", codex, { model: "small", effort: "high" }).effort).toBe("high");
    expect(turnModel("claude", [model("haiku")], { model: "haiku", effort: "max" })).toEqual({ model: "haiku", reasoningEffort: null });
    expect(pickedModel("gemini", codex, {}).efforts).toEqual(["medium", "max"]);
  });

  it("knows a model by the short name the CLI also takes", () => {
    const claude = [model("x", { isDefault: true }), model("claude-opus", { aliases: ["opus"] })];
    expect(pickedModel("claude", claude, { model: "opus" }).label).toBe("CLAUDE-OPUS");
  });

  it("keeps the choice when there is no list to check it against", () => {
    expect(turnModel("codex", [], { model: "gone", effort: "high" })).toEqual({ model: "gone", reasoningEffort: "high" });
    expect(turnModel("codex", [], {})).toEqual({ model: null, reasoningEffort: null });
  });

  it("does not name or change a model that only the session itself knows", () => {
    const own = { keepsOwnModel: true };
    expect(pickedModel("codex", codex, own)).toEqual({ label: "Current model", efforts: [] });
    expect(turnModel("codex", codex, own)).toEqual({ model: null, reasoningEffort: null });
  });

  it("takes Antigravity's IDs apart to show them, and puts them together to send them", () => {
    expect(pickedModel("antigravity", agy, { model: "neon-low" })).toMatchObject({ label: "NEON", effort: "low" });
    expect(turnModel("antigravity", agy, { model: "neon-low" })).toEqual({ model: "neon-low", reasoningEffort: null });
    expect(turnModel("antigravity", agy, { model: "neon", effort: "low" })).toEqual({ model: "neon-low", reasoningEffort: null });
    expect(turnModel("antigravity", agy, {})).toEqual({ model: "neon-high", reasoningEffort: null });
    expect(changeModel("antigravity", agy[1]!, "low")).toEqual({ model: "orchestrator", reasoningEffort: null });
  });

  it("keeps the effort when the next model has it, else takes that model's own", () => {
    expect(changeModel("codex", codex[0]!, "high")).toEqual({ model: "small", reasoningEffort: "high" });
    expect(changeModel("codex", codex[0]!, "max")).toEqual({ model: "small", reasoningEffort: "low" });
  });
});

describe("permissions", () => {
  const labels = (provider: ChatSessionProvider, ...rest: [ProviderCatalogSnapshot?, ("auto" | "ask")?]) =>
    modeChoices(provider, ...rest).map((mode) => modeText(provider, mode).label);

  it("names them as each CLI does, from least to most permissive", () => {
    expect(labels("claude", snapshot("claude"))).toEqual(["Plan", "Manual", "Accept edits", "Auto", "Bypass permissions"]);
    expect(labels("codex", snapshot("codex"))).toEqual(["Plan", "Default permissions", "Auto-review", "Full access"]);
    expect(labels("antigravity", snapshot("antigravity"))).toEqual(["Plan", "Default", "Accept edits", "Auto", "Skip permissions"]);
    expect(labels("gemini", snapshot("gemini"))).toEqual(["Plan", "Default", "Auto edit", "YOLO"]);
    for (const provider of CHAT_PROVIDER_IDS) {
      for (const mode of accessModesFor(provider)) expect(modeText(provider, mode).detail).not.toBe("");
    }
  });

  it("shows a mode only older chats have to those chats alone, in access order", () => {
    expect(labels("codex", snapshot("codex"), "auto")).toEqual([
      "Plan",
      "Default permissions",
      "Auto-review",
      "Project only",
      "Full access",
    ]);
    expect(labels("codex", snapshot("codex"), "ask")).toEqual([
      "Plan",
      "Ask first",
      "Default permissions",
      "Auto-review",
      "Full access",
    ]);
  });

  it("offers an older daemon only the modes it knows, in access order", () => {
    expect(modeChoices("claude", snapshot("claude", false))).toEqual(["plan", "ask", "auto"]);
    expect(modeChoices("codex", snapshot("codex", false))).toEqual(["plan", "ask", "auto", "full"]);
    expect(startMode("claude", modeChoices("claude", snapshot("claude", false)))).toBe("ask");
  });

  it("starts in Claude's auto mode, or in manual with a model that lacks it", () => {
    const lacks = model("old", { supportsAutoMode: false });
    expect(startMode("claude", modeChoices("claude", snapshot("claude")))).toBe("review");
    const modes = modeChoices("claude", snapshot("claude"), "review", lacks);
    expect(modes).not.toContain("review");
    expect(usedMode(["ask", "plan", "auto"], "review")).toBe("ask");
    expect(startMode("claude", ["ask", "plan", "auto"])).toBe("ask");
  });

  it("never widens access on its own when a chat changes its AI", () => {
    for (const from of CHAT_PROVIDER_IDS) {
      for (const current of accessModesFor(from)) {
        for (const to of CHAT_PROVIDER_IDS) {
          for (const remembered of [undefined, ...PermissionModeSchema.options]) {
            const next = switchMode(to, modeChoices(to, snapshot(to)), current, remembered);
            // Codex has no mode that asks first, so its default stands in, inside its sandbox.
            const standsIn = to === "codex" && current === "ask" && next === "edits";
            expect(standsIn || ACCESS_RANK[next] <= ACCESS_RANK[current]).toBe(true);
            if (isUnrestricted(to, next)) expect(remembered).toBe(next);
          }
        }
      }
    }
    expect(switchMode("codex", modeChoices("codex", snapshot("codex")), "plan", "full")).toBe("plan");
  });
});
