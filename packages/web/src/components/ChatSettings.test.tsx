// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderCatalogSnapshot } from "@gomsoon/protocol";
import { rememberProviderNames } from "../lib/provider-labels";
import { ChatSettings, usableProviders } from "./ChatSettings";

const agent: ProviderCatalogSnapshot = {
  provider: "acp-picker",
  enabled: true,
  available: true,
  binaryPath: null,
  models: [],
  accessModes: ["ask"],
  discoveredAt: "2026-12-28T00:00:00.000Z",
};

const container = document.createElement("div");
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
});

it("offers a usable agent that lists no models, but not a disabled one", () => {
  expect(usableProviders([agent], "claude")).toContain("acp-picker");
  expect(usableProviders([{ ...agent, enabled: false }], "claude")).not.toContain("acp-picker");
});

it("picks such an agent by its name, with the CLI's default model", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  Element.prototype.scrollIntoView = () => {};
  rememberProviderNames([{ provider: "acp-picker", displayName: "Local agent" }]);
  const onPick = vi.fn();
  root = createRoot(container);
  await act(async () => root!.render(
    <ChatSettings
      provider="claude"
      catalogs={[agent]}
      choice={{ mode: "ask" }}
      leavesRoom={false}
      modeDisabled={false}
      onPick={onPick}
      onPickMode={() => {}}
    />,
  ));
  const click = (text: string) => act(async () => {
    // Only the panel's own rows: the button under the message box can read the same.
    [...container.querySelectorAll<HTMLButtonElement>(".ws-panel-item")]
      .find((el) => el.textContent?.includes(text))!
      .click();
  });
  await act(async () => container.querySelector<HTMLButtonElement>(".ws-pick-model")!.click());
  expect(container.querySelector(".ws-model-panel .ws-panel-head button")?.textContent).toBe("Done");
  await click("Local agent");
  await click("Default model");
  expect(onPick).toHaveBeenCalledWith("acp-picker", { model: null, reasoningEffort: null });
});

it("applies a permission once and closes without a Done button", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  Element.prototype.scrollIntoView = () => {};
  const onPickMode = vi.fn();
  root = createRoot(container);
  await act(async () => root!.render(
    <ChatSettings
      provider="codex"
      catalogs={[{ ...agent, provider: "codex", accessModes: ["plan", "full"] }]}
      choice={{ mode: "full" }}
      leavesRoom={false}
      modeDisabled={false}
      onPick={() => {}}
      onPickMode={onPickMode}
    />,
  ));
  await act(async () => container.querySelector<HTMLButtonElement>(".ws-pick-mode")!.click());
  const panel = container.querySelector<HTMLDialogElement>("dialog[open]")!;
  expect(panel.textContent).not.toContain("Done");
  await act(async () => panel.querySelector<HTMLButtonElement>('[aria-pressed="false"]')!.click());
  expect(onPickMode).toHaveBeenCalledExactlyOnceWith("plan");
  expect(panel.open).toBe(false);
});

it("shows and updates OS write sandbox mode inside the permissions panel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  Element.prototype.scrollIntoView = () => {};
  const onPickSandbox = vi.fn();
  root = createRoot(container);
  await act(async () => root!.render(
    <ChatSettings
      provider="claude"
      catalogs={[{ ...agent, provider: "claude", accessModes: ["auto", "ask"] }]}
      choice={{ mode: "auto" }}
      leavesRoom={false}
      modeDisabled={false}
      sandboxMode={null}
      workspaceSandboxMode="workspace-write"
      onPick={() => {}}
      onPickMode={() => {}}
      onPickSandbox={onPickSandbox}
    />,
  ));
  const modeButton = container.querySelector<HTMLButtonElement>(".ws-pick-mode")!;
  expect(modeButton.textContent).toContain("Sandbox");
  await act(async () => modeButton.click());
  const group = container.querySelector('[aria-label="OS write sandbox"]')!;
  expect(group).not.toBeNull();
  const buttons = [...group.querySelectorAll<HTMLButtonElement>("button")];
  expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(buttons[0]?.textContent).toContain("Inherit (Workspace-Write)");
  await act(async () => buttons[1]!.click());
  expect(onPickSandbox).toHaveBeenCalledWith("off");
  await act(async () => buttons[2]!.click());
  expect(onPickSandbox).toHaveBeenCalledWith("workspace-write");
});

it("offers the model's speeds under effort and resets speed when the next model lacks it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  Element.prototype.scrollIntoView = () => {};
  const onPick = vi.fn();
  const base = { provider: "codex", isDefault: false, supportsReasoningEffort: true, reasoningLevels: ["high"] };
  const models = [
    { ...base, id: "sol", label: "Sol", speeds: [{ id: "priority", label: "Fast" }] },
    { ...base, id: "other", label: "Other" },
  ];
  root = createRoot(container);
  await act(async () => root!.render(<ChatSettings provider="codex"
    catalogs={[{ ...agent, provider: "codex", models }]}
    choice={{ model: "sol", effort: "high", mode: "ask", speed: "priority" }}
    leavesRoom={false} modeDisabled={false} onPick={onPick} onPickMode={() => {}} />));
  const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  await click(".ws-pick-model");
  expect(container.querySelector('.ws-speed [aria-pressed="true"]')?.textContent).toBe("Fast");
  await click(".ws-speed button");
  expect(onPick).toHaveBeenCalledWith("codex", { model: "sol", speed: null });
  await click('[aria-label="Codex models"] button:last-child');
  expect(onPick).toHaveBeenCalledWith("codex", { model: "other", reasoningEffort: "high", speed: null });
});
