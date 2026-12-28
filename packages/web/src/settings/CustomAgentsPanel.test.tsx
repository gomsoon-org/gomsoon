// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchCustomAgents, saveCustomAgent } from "../api";
import type { CustomAgent } from "../lib/custom-agents";
import { CustomAgentsPanel } from "./CustomAgentsPanel";

vi.mock("../api", () => ({ fetchCustomAgents: vi.fn(), saveCustomAgent: vi.fn() }));

const agent: CustomAgent = {
  id: "acp-1",
  revision: 2,
  name: "Local agent",
  executable: "/opt/bin/agent",
  args: ["--acp"],
  env: { API_TOKEN: null },
  enabled: true,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onChanged = vi.fn();
const spyConfirm = () => vi.spyOn(window, "confirm");
let confirm: ReturnType<typeof spyConfirm>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  confirm = spyConfirm().mockReturnValue(true);
  // jsdom only submits a form that is in the document.
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  confirm.mockRestore();
  vi.unstubAllGlobals();
});

async function open(agents: CustomAgent[] = [agent]) {
  vi.mocked(fetchCustomAgents).mockResolvedValue(agents);
  vi.mocked(saveCustomAgent).mockResolvedValue(agents);
  await act(async () => root.render(<CustomAgentsPanel onChanged={onChanged} />));
}

function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name,
  );
  if (!found) throw new Error(`No button named ${name}`);
  return found;
}

const click = (name: string) => act(async () => button(name).click());

const flip = (label: string) => act(async () => (field(label) as HTMLInputElement).click());

function field(label: string): HTMLInputElement | HTMLTextAreaElement {
  const found = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[aria-label="${label}"]`,
  );
  if (!found) throw new Error(`No field labelled ${label}`);
  return found;
}

async function type(label: string, value: string) {
  const input = field(label);
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("adds an agent without an id and refreshes the provider list", async () => {
  await open([]);
  await click("Add agent");
  await type("Name", "New agent");
  await type("Executable", "/opt/bin/new");
  await type("Arguments", "--acp");
  await click("Add variable");
  await type("Variable 1 name", "API_TOKEN");
  await type("Variable 1 value", "typed");
  expect(field("Variable 1 value").getAttribute("type")).toBe("password");
  await click("Save agent");
  expect(vi.mocked(saveCustomAgent).mock.calls).toStrictEqual([
    [{
      name: "New agent",
      executable: "/opt/bin/new",
      args: ["--acp"],
      env: { API_TOKEN: "typed" },
      enabled: true,
    }],
  ]);
  expect(confirm).not.toHaveBeenCalled();
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it("saves a rename without asking and keeps the masked secret", async () => {
  await open();
  await click("Edit Local agent");
  expect(field("Variable 1 value").value).toBe("");
  await type("Name", "Renamed");
  await click("Save agent");
  expect(confirm).not.toHaveBeenCalled();
  expect(saveCustomAgent).toHaveBeenCalledWith({ ...agent, name: "Renamed" });
});

it("leaves consent to the first continuation of each earlier chat", async () => {
  await open();
  await click("Edit Local agent");
  await type("Executable", "/opt/bin/other");
  await type("Arguments", "--acp\n--verbose");
  await click("Save agent");
  expect(confirm).not.toHaveBeenCalled();
  expect(saveCustomAgent).toHaveBeenCalledWith({
    ...agent,
    executable: "/opt/bin/other",
    args: ["--acp", "--verbose"],
  });
});

it("warns that disabling stops the agent, and does nothing when declined", async () => {
  await open();
  confirm.mockReturnValue(false);
  await flip("Enable Local agent");
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/stops immediately/i));
  expect(saveCustomAgent).not.toHaveBeenCalled();
  expect((field("Enable Local agent") as HTMLInputElement).checked).toBe(true);
  confirm.mockReturnValue(true);
  await flip("Enable Local agent");
  expect(saveCustomAgent).toHaveBeenCalledWith({ ...agent, enabled: false });
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it("re-enables without a warning and offers no way to delete", async () => {
  await open([{ ...agent, enabled: false }]);
  expect(container.textContent).not.toMatch(/delete/i);
  await flip("Enable Local agent");
  expect(confirm).not.toHaveBeenCalled();
  expect(saveCustomAgent).toHaveBeenCalledWith({ ...agent, enabled: true });
});

it("shows a failed save, keeps the draft and reloads the list", async () => {
  await open();
  vi.mocked(saveCustomAgent).mockRejectedValueOnce(Object.assign(new Error("stale"), { status: 409 }));
  await click("Edit Local agent");
  await type("Name", "Renamed");
  await click("Save agent");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("stale");
  expect(field("Name").value).toBe("Renamed");
  expect(fetchCustomAgents).toHaveBeenCalledTimes(2);
  expect(onChanged).not.toHaveBeenCalled();
});

it("offers a retry when the list cannot be loaded", async () => {
  vi.mocked(fetchCustomAgents).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([agent]);
  await act(async () => root.render(<CustomAgentsPanel onChanged={onChanged} />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
  await click("Retry");
  expect(container.textContent).toContain("Local agent");
});
