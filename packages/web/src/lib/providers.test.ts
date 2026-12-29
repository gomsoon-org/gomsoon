import { describe, expect, it } from "vitest";
import type { ModelDescriptor, ProviderCatalogSnapshot } from "@gomsoon/protocol";
import { installedProviders, modelOptions } from "./providers";

const catalog = (
  provider: ProviderCatalogSnapshot["provider"],
  code?: "binary_not_found" | "auth_required" | "disabled" | "process_exit",
): ProviderCatalogSnapshot => ({
  provider,
  enabled: code !== "disabled",
  available: !code,
  binaryPath: code ? null : `/bin/${provider}`,
  models: [],
  discoveredAt: "2026-12-23T00:00:00.000Z",
  ...(code ? { error: { code, message: code } } : {}),
});

describe("installedProviders", () => {
  it("does not restore unavailable custom agents when none work", () => {
    expect(installedProviders([catalog("acp-1", "disabled"), catalog("acp-2", "process_exit")])).toEqual([]);
  });
  it("offers registered providers from the catalog in addition to the built-ins", () => {
    expect(installedProviders([catalog("custom-cli"), catalog("codex")])).toEqual(["codex", "custom-cli"]);
  });

  it("keeps the selected runtime ID instead of silently starting a different agent", () => {
    expect(installedProviders([catalog("codex")], "test-5")).toEqual(["codex", "test-5"]);
  });

  it("leaves out a disabled custom agent, unless it is the selected one", () => {
    const catalogs = [catalog("codex"), catalog("acp-1", "disabled")];
    expect(installedProviders(catalogs)).toEqual(["codex"]);
    // The host refuses it; another agent must not be started in its place.
    expect(installedProviders(catalogs, "acp-1")).toEqual(["codex", "acp-1"]);
  });

  it("leaves out only the CLIs that are not installed", () => {
    expect(
      installedProviders([
        catalog("claude"),
        catalog("codex", "process_exit"),
        catalog("gemini", "binary_not_found"),
        catalog("antigravity"),
      ]),
    ).toEqual(["claude", "codex", "antigravity"]);
  });

  it("keeps an installed but signed-out Copilot CLI visible while hiding a missing binary", () => {
    expect(
      installedProviders([catalog("claude"), catalog("copilot", "auth_required")]),
    ).toEqual(["claude", "copilot"]);
    expect(
      installedProviders([catalog("claude"), catalog("copilot", "binary_not_found")]),
    ).toEqual(["claude"]);
  });

  it("offers every provider before the catalogs arrive or when none is installed", () => {
    const all = ["claude", "codex", "antigravity", "gemini"];
    expect(installedProviders([])).toEqual(all);
    expect(
      installedProviders(
        (["claude", "codex", "gemini", "antigravity"] as const).map((id) =>
          catalog(id, "binary_not_found"),
        ),
      ),
    ).toEqual(all);
  });
});

const model = (id: string, label: string, reasoningLevels: string[]): ModelDescriptor => ({
  id,
  label,
  provider: "antigravity",
  isDefault: false,
  supportsReasoningEffort: reasoningLevels.length > 0,
  reasoningLevels,
  reasoningLabels: { low: "Low", high: "High", xhigh: "XHigh" },
});

describe("modelOptions", () => {
  it("offers each Antigravity effort as its own choice, named as agy names it", () => {
    expect(
      modelOptions("antigravity", [
        model("gemini-4-neon", "Gemini Neon", ["low", "xhigh"]),
        model("gemini-pro-orchestrator", "Orchestrator (Carbon)", []),
      ]),
    ).toMatchObject([
      { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
      { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    ]);
  });

  it("leaves other providers' models alone", () => {
    const models = [model("gpt", "GPT", ["low"])];
    expect(modelOptions("codex", models)).toBe(models);
  });

  it("keeps a chat's model selectable when it names no effort", () => {
    const models = [model("gemini-4-neon", "Gemini Neon", ["low", "high"])];
    expect(
      modelOptions("antigravity", models, "gemini-4-neon").map((m) => [m.id, m.label]),
    ).toEqual([
      ["gemini-4-neon", "Gemini Neon"],
      ["gemini-4-neon-low", "Gemini Neon (Low)"],
      ["gemini-4-neon-high", "Gemini Neon (High)"],
    ]);
  });
});
