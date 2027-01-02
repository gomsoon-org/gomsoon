// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PhoneHeader, type PhoneHeaderProps } from "./PhoneHeader";

let host: HTMLDivElement;
let root: Root;
const onView = vi.fn();
const nav = { onOpenSidebar: vi.fn(), onSearch: vi.fn(), hasUpdate: false, connected: true, connectionLabel: "Offline" };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(props: Partial<PhoneHeaderProps> = {}) {
  act(() => root.render(
    <PhoneHeader nav={nav} title="Fix login" place="demo · main" hiddenNames={null} view="chat"
      onView={onView} diffCount={2} canUseTerminal pendingCount={0} account={<span>Work</span>} {...props} />,
  ));
}
const detail = () => host.querySelector(".phone-names p")!.textContent;
const button = (name: string) => [...host.querySelectorAll("button")]
  .find(b => (b.getAttribute("aria-label") ?? b.querySelector("span")?.textContent) === name);

it("names the chat and its place, and opens the diff", () => {
  render();
  expect(host.querySelector("h1")!.textContent).toBe("Fix login");
  expect(detail()).toBe("Live, demo · main");
  act(() => button("Diff, 2 files")!.click());
  expect(onView).toHaveBeenCalledWith("diff");
});

it("marks a forked chat by its name", () => {
  render();
  expect(host.querySelector("h1 .gm-fork-icon")).toBeNull();
  render({ forked: true });
  expect(host.querySelector("h1 .gm-fork-icon")).not.toBeNull();
  render({ forked: true, view: "terminal" });
  expect(host.querySelector("h1 .gm-fork-icon")).toBeNull();
});

it("shows the active sandbox badge in the chat header when sandboxActive is true", () => {
  render();
  expect(host.querySelector(".phone-sandbox-badge")).toBeNull();
  render({ sandboxActive: true });
  expect(host.querySelector(".phone-sandbox-badge")?.textContent).toContain("Sandbox");
  render({ sandboxActive: true, view: "diff" });
  expect(host.querySelector(".phone-sandbox-badge")).toBeNull();
});

it("names the model instead of showing the diff button while a follow-up is written", () => {
  render({ hiddenNames: "Opus Medium" });
  expect(detail()).toBe("Live, Opus Medium · demo · main");
  expect(button("Diff, 2 files")).toBeUndefined();
  expect(button("Diff")).toBeDefined();
});

it("puts a lost connection before everything else", () => {
  render({ nav: { ...nav, connected: false }, hiddenNames: "Opus Medium", view: "diff", pendingCount: 1 });
  expect(detail()).toBe("Offline · Fix login");
  expect(host.querySelector(".phone-names p")!.getAttribute("role")).toBe("status");
});

it("leads back to the chat and says when it waits for approval", () => {
  render({ view: "terminal", pendingCount: 1 });
  expect(host.querySelector("h1")!.textContent).toBe("Terminal");
  expect(detail()).toBe("Needs approval (1)");
  act(() => button("Back to chat")!.click());
  expect(onView).toHaveBeenCalledWith("chat");
});

it("keeps every other destination in the menu", () => {
  render();
  act(() => button("Terminal")!.click());
  expect(onView).toHaveBeenCalledWith("terminal");
  act(() => button("Search everywhere")!.click());
  expect(nav.onSearch).toHaveBeenCalledOnce();
  expect(host.querySelector(".phone-menu")!.textContent).toContain("Work");
});

it("offers no diff or terminal without a folder", () => {
  render({ diffCount: null });
  expect(button("Diff")).toBeUndefined();
  expect(button("Terminal")).toBeUndefined();
  expect(button("Search everywhere")).toBeDefined();
});

it("marks the menu when something in it needs an answer", () => {
  render({ menuAlert: "team needs approval" });
  expect(button("More (team needs approval)")!.querySelector(".sb-update-dot")).not.toBeNull();
});

it("keeps the chat context without claiming a pending connection is live", () => {
  render({ nav: { ...nav, connected: false, connectionLabel: "" } });
  expect(detail()).toBe("demo · main");
  expect(host.querySelector(".phone-dot")).toBeNull();
});

it("offers Subagents in the More menu when subagents exist and flags alerts", () => {
  const onOpenSubagents = vi.fn();
  render({ subagentCount: 2, subagentAlert: "needs_input", onOpenSubagents });
  expect(button("More (subagent needs attention)")!.querySelector(".sb-update-dot")).not.toBeNull();
  act(() => button("Subagents")!.click());
  expect(onOpenSubagents).toHaveBeenCalledOnce();
});

it("offers Pull Request in the More menu and shows the PR heading when open", () => {
  render({ showPr: true, prNumber: 346, prFailingCount: 1 });
  expect(button("Pull Request")!.textContent).toContain("#346 · 1 failed");
  act(() => button("Pull Request")!.click());
  expect(onView).toHaveBeenCalledWith("pr");
  render({ showPr: true, prNumber: 346, view: "pr" });
  expect(host.querySelector("h1")!.textContent).toBe("PR #346");
});
