import { describe, expect, it } from "vitest";
import type { ModelDescriptor } from "@gomsoon/protocol";
import { changeModel, chatOptions, turnEffort } from "./chat-options";

const model = (id: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor => ({
  id,
  label: id.toUpperCase(),
  provider: "codex",
  isDefault: false,
  supportsReasoningEffort: false,
  reasoningLevels: [],
  ...extra,
});

const codex = [
  model("small", { reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" }),
  model("big", { isDefault: true, reasoningLevels: ["medium", "max"], defaultReasoningLevel: "medium" }),
];

describe("chatOptions", () => {
  // The Codex config may name another model and effort than its list marks as the default.
  it("names no model or effort for a Codex chat that has none", () => {
    expect(chatOptions("codex", codex, { mode: "auto" })).toMatchObject({
      model: undefined,
      efforts: ["medium", "max"],
      effort: undefined,
      modes: ["full", "auto", "ask", "plan"],
      mode: "auto",
    });
  });

  it("names no effort for a chosen model that has none saved", () => {
    expect(chatOptions("codex", codex, { mode: "auto", model: "big" }).effort).toBeUndefined();
    expect(changeModel("codex", codex, { mode: "auto" }, "big")).toEqual({
      model: "big",
      reasoningEffort: "medium",
    });
  });

  it("shows the saved effort of a model the list lacks", () => {
    expect(chatOptions("codex", codex, { mode: "auto", model: "gone", effort: "high" })).toMatchObject({
      efforts: ["high"],
      effort: "high",
    });
  });

  it("drops an effort the chosen model does not have", () => {
    expect(chatOptions("codex", codex, { mode: "auto", model: "small", effort: "max" }).effort).toBe("low");
    expect(chatOptions("codex", codex, { mode: "auto", model: "small", effort: "high" }).effort).toBe("high");
  });

  it("leaves the effort to the CLI when its list names no default", () => {
    const claude = [model("opus", { isDefault: true, reasoningLevels: ["low", "max"] })];
    expect(chatOptions("claude", claude, { mode: "full" })).toMatchObject({
      efforts: ["low", "max"],
      effort: undefined,
      modes: ["auto", "ask", "plan"],
      mode: "auto",
    });
  });

  it("has no effort control where the effort is not a setting of its own", () => {
    const levels = [model("m", { reasoningLevels: ["low", "high"] })];
    expect(chatOptions("gemini", levels, { mode: "auto" }).efforts).toEqual([]);
    const agy = chatOptions("antigravity", levels, { mode: "auto", model: "m-high" });
    expect(agy.models.map((m) => m.id)).toEqual(["m-low", "m-high"]);
    expect(agy.efforts).toEqual([]);
  });

  it("still shows the saved effort when the CLI list could not be read", () => {
    expect(chatOptions("codex", [], { mode: "auto", effort: "high" })).toMatchObject({
      efforts: ["high"],
      effort: "high",
    });
    expect(chatOptions("gemini", [], { mode: "auto", effort: "high" }).efforts).toEqual([]);
  });

  it("keeps the chat's model listed when the CLI list lacks it or could not be read", () => {
    expect(chatOptions("codex", codex, { mode: "auto", model: "gone" }).models.map((m) => m.id)).toEqual([
      "small",
      "big",
      "gone",
    ]);
    expect(chatOptions("codex", [], { mode: "full" })).toMatchObject({
      models: [],
      model: undefined,
      efforts: [],
      mode: "full",
    });
  });

  it("names no model for a chat that keeps a model the app does not know", () => {
    expect(chatOptions("codex", codex, { mode: "auto", keepsOwnModel: true })).toMatchObject({
      model: undefined,
      efforts: [],
      effort: undefined,
    });
  });
});

describe("changeModel", () => {
  it("keeps the effort the new model has, else takes that model's default", () => {
    expect(changeModel("codex", codex, { mode: "auto", model: "big", effort: "max" }, "small")).toEqual({
      model: "small",
      reasoningEffort: "low",
    });
    expect(changeModel("codex", codex, { mode: "auto", model: "small", effort: "high" }, "small")).toEqual({
      model: "small",
      reasoningEffort: "high",
    });
  });

  it("leaves no effort behind where the model ID already names it", () => {
    const levels = [model("m", { reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" })];
    expect(changeModel("antigravity", levels, { mode: "auto", effort: "low" }, "m-high")).toEqual({
      model: "m-high",
      reasoningEffort: null,
    });
  });
});

describe("the model and effort a chat without a choice shows and sends", () => {
  const levels = { reasoningLevels: ["low", "max"] };

  it("names no model where the CLI list cannot tell which one runs", () => {
    // Claude's list marks its own default even when the user's settings name another model.
    const claude = [model("opus", { isDefault: true, ...levels }), model("haiku", levels)];
    expect(chatOptions("claude", claude, { mode: "auto" })).toMatchObject({
      model: undefined,
      efforts: ["low", "max"],
    });
    // An account can have another default than the one listed, and Gomsoon's config can mark one.
    for (const provider of ["gemini", "antigravity"] as const) {
      expect(chatOptions(provider, claude, { mode: "auto" }).model).toBeUndefined();
    }
  });

  it("sends no saved effort to a listed model that has no effort setting", () => {
    const claude = [model("haiku"), model("opus", levels)];
    expect(turnEffort("claude", claude, { mode: "auto", model: "haiku", effort: "max" })).toBeNull();
    // Antigravity and Gemini name no efforts here, so theirs is kept as saved.
    expect(turnEffort("antigravity", claude, { mode: "auto", model: "haiku", effort: "max" })).toBe("max");
  });

  it("sends only an effort the chat can show", () => {
    expect(turnEffort("codex", codex, { mode: "auto", model: "small", effort: "max" })).toBe("low");
    expect(turnEffort("codex", codex, { mode: "auto", model: "small", effort: "high" })).toBe("high");
    expect(turnEffort("codex", codex, { mode: "auto", model: "small" })).toBeNull();
    // With no list to check against, the chat keeps what was chosen earlier.
    expect(turnEffort("codex", [], { mode: "auto", model: "small", effort: "max" })).toBe("max");
  });
});
