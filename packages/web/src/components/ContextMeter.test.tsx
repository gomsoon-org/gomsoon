// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ContextUsage } from "@gomsoon/protocol";
import { ContextMeter } from "./ContextMeter";

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot>;
const change = vi.fn(async () => {});
const sample: ContextUsage = {
  id: "first", used: 120100, window: 400000, choices: [1000000, 500000, 400000, 300000],
  compact: true, categories: [{ name: "Messages", tokens: 47600 }],
};
function render(usage = sample, limit: number | null = null, busy = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root ??= createRoot(host);
  act(() => root.render(<ContextMeter usage={usage} limit={limit} model="Opus" busy={busy} disabled={false} change={change} />));
}
async function click(text: string) {
  const button = [...host.querySelectorAll("button")].find(el => el.textContent?.includes(text));
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
afterEach(() => {
  act(() => root.unmount());
  root = undefined!;
  change.mockClear();
  vi.unstubAllGlobals();
});

it("uses the selected window and confirms manual compaction without sending the draft", async () => {
  render();
  expect(host.textContent).toContain("30%");
  await click("Context");
  expect(host.textContent).toContain("11.9%");
  await click("1M");
  expect(change).toHaveBeenCalledWith({ contextChange: { id: "first", value: 1000000 } });
  render(sample, 1000000);
  expect(host.textContent).toContain("12%");
  await click("Compact now");
  await click("Cancel");
  expect(change).toHaveBeenCalledTimes(1);
  await click("Compact now");
  await click("Compact now");
  expect(change).toHaveBeenLastCalledWith({ contextChange: { id: "first", value: "compact" } });
});
it("keeps the running window and blocks undersized choices", async () => {
  render({ ...sample, used: 352000 }, 1000000, true);
  await click("Context");
  expect(host.textContent).toContain("88%");
  await click("300K");
  expect(change).not.toHaveBeenCalled();
});
it("expires a confirmation when the provider reports a new reading", async () => {
  render({ ...sample, threshold: 367000 });
  await click("Context");
  expect(host.textContent).toContain("367K");
  await click("Compact now");
  render({ ...sample, id: "second" });
  await click("Compact now");
  expect(change).not.toHaveBeenCalled();
});
it("offers no controls for a read-only agent", async () => {
  render({ ...sample, compact: false, choices: [] });
  await click("Context");
  expect(host.textContent).not.toMatch(/Compaction window|Compact now/);
});
