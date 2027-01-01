// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamChat } from "./TeamChat";
import { MemberAccess } from "./MemberPanel";
import { createChatMemory } from "./state";

vi.mock("../usage/Usage", () => ({
  useUsage: () => ({ used: true }),
  UsagePercent: () => <span>Personal usage</span>,
}));
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
  Element.prototype.scrollIntoView = () => {};
  root = createRoot(host);
  document.body.append(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const click = (text: string) => act(async () => {
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
  expect(button, text).toBeDefined();
  button!.click();
});
const catalogs = ["codex", "claude", "antigravity"].map((provider) => ({
  provider, enabled: true, available: true, binaryPath: null, discoveredAt: "2026-12-28T00:00:00Z", accessModes: ["ask", "plan"],
  models: [{ provider, id: provider + "-1", label: provider + " model", isDefault: true,
    supportsReasoningEffort: true, reasoningLevels: ["medium", "high"], defaultReasoningLevel: "medium" }],
}));
function fakeTeam(owner: boolean) {
  let receive: (update: unknown) => void;
  const self = { member: "sam", allowed: false, catalogs };
  const events = [
    { of: "share", state: "active", name: "Demo" },
    { of: "member", state: "joined", member: "sam", name: "Sam Lee" },
    { of: "tree", tree: "main", name: "main", state: "active" },
  ].map((body, i) => ({ type: "state", body, share: "one", seq: i + 1 }));
  const call = vi.fn(async ({ op, message, ...args }) => {
    if (op === "replay") {
      events.forEach((event) => receive({ type: "message", share: "one", message: event }));
      return { ok: true };
    }
    const { request, action, body } = message ?? args;
    const reply = (type: string, data: object) => ({ version: 1, type, body: data, share: "one", request });
    if (body.of === "events") return { ok: true, value: [...events, reply("accepted", {})] };
    if (action === "aiAccess" && body.allowed !== undefined) self.allowed = body.allowed;
    const answer = action === "aiAccess" ? reply("aiAccess", { ...self })
      : action === "history" ? reply("context", { member: "sam", latest: events.length })
      : reply("accepted", { run: "task" });
    return { ok: true, value: owner ? [answer] : answer };
  });
  vi.stubGlobal("gomsoonDesktop", { team: { call, onUpdate: (fn: typeof receive) => { receive = fn; } } });
  return { self, call };
}
const noop = () => {};
it.each([true, false])("uses only host access and the selected settings per send (owner %s)", async (owner) => {
  const { self, call } = fakeTeam(owner);
  const provider = owner ? "claude" : "antigravity";
  await act(async () => root.render(<TeamChat session={{ share: "one", owner }} memory={createChatMemory()}
    connected close={noop} refresh={noop} manage={noop} pending={false} />));
  expect(host.textContent).toContain("Demo · Shared");
  expect(host.textContent).not.toContain("Your account");
  expect(host.textContent).toContain("Read only");
  expect(host.querySelector("textarea")).toBeNull();
  self.allowed = true;
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  await click("codex model");
  expect(host.textContent).not.toMatch(/Personal usage|Usage & history/);
  await click(owner ? "Claude Code" : "Antigravity");
  await click(provider + " model");
  await click("high");
  await click("Done");
  await act(async () => host.querySelector<HTMLButtonElement>(".ws-pick-mode")!.click());
  await click("Plan");
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Hello");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Send");
  const messages = call.mock.calls.map(([c]) => c.message ?? c);
  expect(messages.find((m) => m.action === "aiAccess").body).toEqual({});
  expect(messages.find((m) => m.action === "send").body).toMatchObject({
    text: "Hello", provider, mode: "plan", model: provider + "-1", reasoningEffort: "high",
  });
  self.member = "different";
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(host.querySelector("textarea")).toBeNull();
});
it("loads one member, saves only on request and supports revocation", async () => {
  const { self, call } = fakeTeam(true);
  const back = vi.fn();
  for (const allowed of [true, false]) {
    await act(async () => root.render(<MemberAccess key={String(allowed)} share="one" project="Demo"
      person={{ member: "sam", name: "Sam Lee" }} back={back} />));
    expect(host.textContent).toContain("Usage counts against your plans");
    expect(host.querySelectorAll("input")).toHaveLength(1);
    const checkbox = host.querySelector("input")!;
    expect(checkbox.checked).toBe(!allowed);
    await act(async () => checkbox.click());
    expect(self.allowed).toBe(!allowed);
    await click("Save access");
    expect(self.allowed).toBe(allowed);
  }
  expect(back).toHaveBeenCalledTimes(2);
  expect(call.mock.calls.map(([c]) => c.message.body)).toEqual([
    { member: "sam" }, { member: "sam", allowed: true }, { member: "sam" }, { member: "sam", allowed: false },
  ]);
});

it("closes the composer on revoked access, malformed data or a failed read, then recovers", async () => {
  const { self, call } = fakeTeam(false);
  self.allowed = true;
  await act(async () => root.render(<TeamChat session={{ share: "one", owner: false }} memory={createChatMemory()}
    connected close={noop} refresh={noop} manage={noop} pending={false} />));
  const tick = async () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(host.querySelector("textarea")).not.toBeNull();
  self.allowed = false;
  await tick();
  expect(host.querySelector("textarea")).toBeNull();
  self.allowed = true;
  await tick();
  expect(host.querySelector("textarea")).not.toBeNull();
  call.mockRejectedValueOnce(new Error("unavailable"));
  await tick();
  expect(host.querySelector("textarea")).toBeNull();
  await tick();
  expect(host.querySelector("textarea")).not.toBeNull();
  Object.assign(self, { allowed: "false" });
  await tick();
  expect(host.querySelector("textarea")).toBeNull();
});

it("does not offer save when the owner reads a different member's access", async () => {
  const { self, call } = fakeTeam(true);
  self.member = "other";
  await act(async () => root.render(<MemberAccess share="one" project="Demo"
    person={{ member: "sam", name: "Sam Lee" }} back={noop} />));
  expect(host.querySelector("input")!.disabled).toBe(true);
  await click("Save access");
  expect(call).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});
