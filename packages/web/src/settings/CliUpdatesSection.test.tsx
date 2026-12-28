// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sharedRemoteClient, type StoredRemoteHost } from "../remote-client";
import { CliUpdatesSection } from "./CliUpdatesSection";

const codex = {
  provider: "codex",
  name: "Codex",
  installed: "1.0.0",
  latest: "1.1.0",
  status: "available",
  message: null,
};
const snapshot = (status = "available") => ({
  checkedAt: new Date().toISOString(),
  items: [
    { ...codex, provider: "gemini", name: "Gemini CLI", status: "current", installed: "1.1.0" },
    { ...codex, status, message: status === "failed" ? "Installer failed" : null },
  ],
});

let root: Root;
let container: HTMLElement;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent?.includes(label))!;
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock.mockReset());
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("checks on open, puts pending versions first and lets the user recheck", async () => {
  fetchMock.mockImplementation(async () => Response.json(snapshot()));
  await act(async () => root.render(<CliUpdatesSection hostId={null} hostName="This Mac" />));
  expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/cli-updates");
  expect(container.textContent).toContain("1.0.0 → 1.1.0");
  expect(container.textContent).not.toContain("Gemini CLI");
  act(() => button("View all").click());
  expect(container.textContent).toMatch(/Codex.*Gemini CLI.*Up to date/);
  await act(async () => button("Check again").click());
  expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/cli-updates?refresh=1");
  await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(fetchMock.mock.calls.length).toBeGreaterThan(2);
});

it("sends only the selected version to the paired host, polls, then allows retry", async () => {
  const host = { deviceId: "mac", hostName: "Studio Mac" } as StoredRemoteHost;
  vi.spyOn(sharedRemoteClient, "getStoredHost").mockReturnValue(host);
  vi.spyOn(sharedRemoteClient, "isRemoteMode").mockReturnValue(true);
  const rpc = vi
    .spyOn(sharedRemoteClient, "requestJson")
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot("updating"))
    .mockResolvedValueOnce(snapshot("failed"))
    .mockResolvedValueOnce(snapshot("updated"));
  await act(async () => root.render(<CliUpdatesSection hostId="mac" hostName="Studio Mac" />));
  expect(container.textContent).toContain("Studio Mac");
  await act(async () => button("Update").click());
  expect(rpc).toHaveBeenCalledWith(
    "/api/cli-updates/codex",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ version: "1.1.0" }),
    }),
  );
  expect(container.textContent).toContain("Updating");
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(container.textContent).toContain("Installer failed");
  await act(async () => button("Retry").click());
  expect(container.textContent).toContain("Updated");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps a stale update action from targeting a different Mac", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(snapshot()));
  await act(async () => root.render(<CliUpdatesSection hostId={null} hostName="This Mac" />));
  vi.spyOn(sharedRemoteClient, "getStoredHost").mockReturnValue({ deviceId: "other" } as StoredRemoteHost);
  await act(async () => button("Update").click());
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("allows recovery after a failed check without displaying raw transport errors", async () => {
  fetchMock
    .mockRejectedValueOnce(new Error("internal detail"))
    .mockResolvedValueOnce(Response.json(snapshot()));
  await act(async () => root.render(<CliUpdatesSection hostId={null} hostName="This Mac" />));
  expect(container.querySelector('[role="alert"]')).toBeTruthy();
  expect(container.textContent).not.toContain("internal detail");
  await act(async () => button("Check again").click());
  expect(container.textContent).toContain("Codex");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
