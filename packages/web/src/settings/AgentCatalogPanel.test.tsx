// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGENT_CATALOG } from "@gomsoon/protocol";
import { fetchAgentCatalog, updateAgentCatalog, getActiveRemoteHost } from "../api";
import { AgentCatalogPanel } from "./AgentCatalogPanel";

vi.mock("../api", () => ({
  fetchAgentCatalog: vi.fn(), updateAgentCatalog: vi.fn(), getActiveRemoteHost: vi.fn(),
}));

const cursor = AGENT_CATALOG.find((entry) => entry.title === "Cursor")!;
const added = { id: cursor.id, enabled: true, available: false, builtin: false, provider: "acp-1" };
const onChanged = vi.fn();
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  vi.mocked(getActiveRemoteHost).mockReturnValue(null);
  vi.mocked(fetchAgentCatalog).mockResolvedValue([]);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = () => act(async () => {
  root.render(<AgentCatalogPanel hostId={null} hostName="This Mac" onChanged={onChanged} />);
});
const control = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const click = (label: string) => act(async () => control(label)!.click());

it("keeps bundled search available offline and retries without exposing server details", async () => {
  vi.mocked(fetchAgentCatalog).mockRejectedValueOnce(new Error("private host details"));
  await open();
  expect(container.querySelector('[role="alert"]')?.textContent).not.toContain("private");
  const input = container.querySelector("input[type=search]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " CuRsOr ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.textContent).toContain(cursor.title);
  expect(container.textContent).not.toContain("Gemini CLI");
  expect(container.querySelector("a")?.getAttribute("href")).toBe(cursor.installLink);
  expect(fetchAgentCatalog).toHaveBeenCalledTimes(1);
  expect(control("Add Cursor")?.hasAttribute("disabled")).toBe(true);
  await click("Retry");
  expect(control("Add Cursor")?.hasAttribute("disabled")).toBe(false);
  expect(onChanged).not.toHaveBeenCalled();
});

it("adds, checks installation and confirms before disabling an agent", async () => {
  vi.mocked(updateAgentCatalog).mockResolvedValueOnce([added]).mockResolvedValueOnce([{ ...added, enabled: false }]);
  await open();
  await click("Add Cursor");
  expect(updateAgentCatalog).toHaveBeenCalledWith(cursor.id);
  expect(onChanged).toHaveBeenCalledTimes(1);
  vi.mocked(fetchAgentCatalog).mockResolvedValue([{ ...added, available: true }]);
  await click("Check again for Cursor");
  expect(fetchAgentCatalog).toHaveBeenCalledTimes(2);
  expect(control("Check again for Cursor")).toBeNull();
  expect(onChanged).toHaveBeenCalledTimes(2);
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
  await click("Enable Cursor");
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("reply in progress"));
  expect(updateAgentCatalog).toHaveBeenCalledTimes(1);
  await click("Enable Cursor");
  expect(updateAgentCatalog).toHaveBeenLastCalledWith(cursor.id, false);
  expect((control("Enable Cursor") as HTMLInputElement).checked).toBe(false);
  await click("Enable Cursor");
  expect(updateAgentCatalog).toHaveBeenLastCalledWith(cursor.id, true);
});

it("does not post an action after the active host changes", async () => {
  await open();
  vi.mocked(getActiveRemoteHost).mockReturnValue({ deviceId: "other" } as ReturnType<typeof getActiveRemoteHost>);
  await click("Add Cursor");
  expect(updateAgentCatalog).not.toHaveBeenCalled();
});

it("protects existing plugins and distinguishes a detected runner from a downloaded agent", async () => {
  vi.mocked(fetchAgentCatalog).mockResolvedValue([
    { ...added, id: "fx", builtin: true, provider: "fx" },
    { ...added, id: "auggie", available: true },
    { ...added, id: "fast-agent" },
    { ...added, id: "cline" },
  ]);
  await open();
  expect(control("Enable fx")).toBeNull();
  expect(control("Add fx")).toBeNull();
  expect(control("Enable Auggie CLI")!.closest(".catalog-row")?.textContent).toContain("Runner detected");
  expect(control("Add DimCode")!.closest(".catalog-row")?.textContent).toContain("download and run immediately");
  expect(control("Enable fast-agent")!.closest(".catalog-row")?.querySelector("a")?.href).toContain("docs.astral.sh");
  expect(control("Enable Cline")!.closest(".catalog-row")?.querySelector("a")?.href).toContain("nodejs.org");
});

it("keeps the install guide for an integrated agent whose CLI is missing", async () => {
  vi.mocked(fetchAgentCatalog).mockResolvedValue([
    { ...added, id: "fx", builtin: true, provider: "fx", available: false },
  ]);
  await open();
  expect(control("Add fx")).toBeNull();
  const link = [...document.querySelectorAll("a")].find((a) => a.href.includes("fx.sh"));
  expect(link?.closest(".catalog-row")?.textContent).toContain("Install fx CLI on this Mac");
});

it("requires a fresh status check after a duplicate add", async () => {
  vi.mocked(updateAgentCatalog).mockRejectedValueOnce(Object.assign(new Error("duplicate"), { status: 409 }));
  await open();
  await click("Add Cursor");
  expect(control("Add Cursor")?.hasAttribute("disabled")).toBe(true);
  vi.mocked(fetchAgentCatalog).mockResolvedValue([{ ...added, enabled: false }]);
  await click("Retry");
  expect(control("Add Cursor")).toBeNull();
  expect(control("Enable Cursor")).not.toBeNull();
});
