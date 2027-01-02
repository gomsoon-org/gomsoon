// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MarketCatalog, PluginSummary } from "@gomsoon/protocol";
import { sharedRemoteClient, type StoredRemoteHost } from "../remote-client";
import { PluginsSettings } from "./PluginsSettings";

const commit = "a".repeat(40);
const image = `https://raw.githubusercontent.com/dev/tools/${commit}/bell/preview.png`;
const entries = Array.from({ length: 12 }, (_, i) => ({
  id: `tool-${i}`,
  name: `Tool ${i}`,
  description: "See your projects",
  repository: "dev/tools",
  path: "bell",
  author: "dev",
  category: i % 2 ? "Git" : "Notes",
  commit,
  version: "1.2.3",
  build: [["npm", "ci"], ["node", "file name.js"]],
  cover: image,
  screenshots: [image],
  publishedAt: new Date(2026, 0, i + 1).toISOString(),
  updatedAt: new Date(2026, 1, 12 - i).toISOString(),
  overview: "Review a status report.",
  permissions: i === 0 ? ["Plugin storage", "Run local commands"] : undefined,
  counts: { week: 12 - i, month: i * 10, all: i === 5 ? 500 : 100, previousWeek: 0 },
}));
const target = window as Window & { __gomsoonMarketPlugin?: string };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let catalog: MarketCatalog;
let installed: PluginSummary[];
const calls = vi.fn();

function response(path: string, method?: string, body?: string) {
  const payload = body && JSON.parse(body);
  if (method) calls(method, path, payload);
  if (path === "/api/plugins") return { plugins: installed, enabled: false, agentTools: true, version: "1" };
  if (path === "/api/plugins/marketplace") return catalog;
  if (path.endsWith("/install")) {
    const entry = entries.find(e => e.id === payload.id)!;
    const plugin: PluginSummary = {
      ...entry, tools: [], source: { kind: "github", repository: entry.repository },
      enabled: true, status: "running", error: null, requirement: null, app: null, revision: { commit: "c".repeat(40), subject: "installed", committedAt: entry.publishedAt },
      marketplace: { path: entry.path, autoUpdate: payload.autoUpdate },
    };
    installed = [plugin];
    return { plugin };
  }
  if (path.endsWith("/logs")) return { entries: [] };
  if (path.endsWith("/auto-update")) {
    installed[0]!.marketplace!.autoUpdate = payload.autoUpdate;
    return { plugin: installed[0] };
  }
  throw new Error("Unexpected path " + path);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) =>
    Response.json(response(path, init?.method, init?.body as string)),
  );
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
  catalog = { entries, blocked: [] };
  installed = [];
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete target.__gomsoonMarketPlugin;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  calls.mockClear();
});

function open(controlId: string | null = null) {
  return act(async () => root.render(
    <PluginsSettings revision={1} rowClass={() => "gm-setting-row"} jumpTarget={{ controlId, nonce: 1 }} />,
  ));
}
const field = <T extends HTMLElement>(label: string) => container.querySelector<T>(`[aria-label="${label}"]`)!;
const button = (name: string) => [...container.querySelectorAll("button")].find(
  el => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name,
)!;
const click = (name: string) => act(async () => button(name).click());
const change = (label: string, value: string) => act(async () => {
  const input = field<HTMLInputElement | HTMLSelectElement>(label);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
  input.dispatchEvent(new Event(input.tagName === "INPUT" ? "input" : "change", { bubbles: true }));
});
const link = (detail: string) => act(async () => {
  window.dispatchEvent(new CustomEvent("gomsoon-market-plugin", { detail }));
});

it("shows four image picks, expands to eight and ranks by the selected request period", async () => {
  await open();
  const picks = () => field("Today’s picks").querySelectorAll("img");
  expect(picks()).toHaveLength(4);
  await click("See all 8");
  expect(picks()).toHaveLength(8);
  const first = (section: string) => field(section).querySelector("li")!.textContent;
  expect(first("Popular")).toContain("Tool 0");
  expect(first("New")).toContain("Tool 11");
  expect(first("Recently updated")).toContain("Tool 0");
  await change("Popularity period", "month");
  expect(first("Popular")).toContain("Tool 11");
  await change("Popularity period", "all");
  expect(first("Popular")).toContain("Tool 5");
  await change("Category", "Git");
  await change("Search plugins", "dev tool-11");
  expect(field("Results").querySelectorAll("li")).toHaveLength(1);
  await click("View Tool 11");
  expect(container.querySelector("img")?.src).toBe(image);
  expect(container.querySelector('a[href*="plugin-report"]')?.getAttribute("href")).toContain("plugin=tool-11");
  expect(container.textContent).toContain("Review a status report.");
  expect(calls).not.toHaveBeenCalled();
});

it("shows declared permissions on the plugin detail page", async () => {
  await open();
  await change("Search plugins", "tool-0");
  await click("View Tool 0");
  expect(container.textContent).toContain("Declared permissions");
  expect(container.textContent).toContain("Plugin storage");
  expect(container.textContent).toContain("Run local commands");
});

it("only confirms an approved entry on the paired Mac, then offers an independent update switch", async () => {
  const host = { deviceId: "studio", hostName: "Studio Mac" } as StoredRemoteHost;
  vi.spyOn(sharedRemoteClient, "getStoredHost").mockReturnValue(host);
  vi.spyOn(sharedRemoteClient, "isRemoteMode").mockReturnValue(true);
  vi.spyOn(sharedRemoteClient, "requestJson").mockImplementation(async (path, options) =>
    response(path, options?.method, options?.body));
  target.__gomsoonMarketPlugin = "tool-0";
  await open();
  expect(target.__gomsoonMarketPlugin).toBeUndefined();
  const modal = container.querySelector("dialog")!;
  expect(modal.textContent).toContain("Install Tool 0 on Studio Mac?");
  expect(modal.textContent).toContain("Declared permissions");
  expect(modal.textContent).toContain("Plugin storage");
  expect(modal.textContent).toContain("Run local commands");
  expect(modal.textContent).toContain("npm ci");
  expect(modal.textContent).toContain("file name.js");
  expect(modal.textContent).toContain("network");
  expect(modal.textContent).toContain("turns plugins on");
  const auto = () => field<HTMLInputElement>("Auto-update this plugin");
  expect(auto().checked).toBe(false);
  await act(async () => auto().click());
  await click("Cancel");
  expect(container.querySelector("dialog")).toBeNull();
  await link("tool-1");
  expect(auto().checked).toBe(false);
  expect(calls).not.toHaveBeenCalled();
  await click("Install on Mac");
  expect(calls.mock.calls).toEqual([["POST", "/api/plugins/marketplace/install", {
    id: "tool-1", commit, turnOn: true, autoUpdate: false,
  }]]);
  expect(container.querySelector("dialog")).toBeNull();
  await click("Manage Tool 1");
  const report = new URL(container.querySelector<HTMLAnchorElement>('a[href*="plugin-report"]')!.href);
  expect(report.searchParams.get("plugin")).toBe("tool-1");
  expect(report.searchParams.get("commit")).toBe("c".repeat(40));
  await act(async () => auto().click());
  expect(calls).toHaveBeenLastCalledWith("PUT", "/api/plugins/marketplace/auto-update", {
    id: "tool-1", autoUpdate: true,
  });
  expect(auto().checked).toBe(true);
  await link("tool-1");
  expect(container.querySelector("dialog")).toBeNull();
});

it("keeps direct installs available and rejects unknown and blocked deep links", async () => {
  catalog.blocked = [{ id: "tool-0", commit, reason: "Removed from distribution" }];
  await open("ctrl-plugins-add");
  await click("Add plugin");
  expect(container.textContent).toContain("GitHub repository or folder");
  await click("Cancel");
  for (const id of ["not-in-the-catalog", "tool-0"]) {
    await link(id);
    expect(container.querySelector("dialog")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("unavailable");
  }
  expect(calls).not.toHaveBeenCalled();
});

it("does not install after the selected Mac changes", async () => {
  const host = vi.spyOn(sharedRemoteClient, "getStoredHost").mockReturnValue(null);
  target.__gomsoonMarketPlugin = "tool-0";
  await open();
  host.mockReturnValue({ deviceId: "other", hostName: "Office Mac" } as StoredRemoteHost);
  await click("Install on Mac");
  expect(calls).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Mac changed");
});

it("joins a paired Mac's paged catalog before rendering cards", async () => {
  const text = JSON.stringify(catalog);
  const cursor = "b".repeat(64) + "/73";
  vi.stubGlobal("fetch", async (url: string) => {
    const data = url.endsWith("/marketplace") ? { chunk: text.slice(0, 73), next: cursor }
      : url.endsWith("/page/" + cursor) ? { chunk: text.slice(73), next: null }
      : response(url);
    return Response.json(data);
  });
  await open();
  expect(field("Today’s picks").querySelectorAll("img")).toHaveLength(4);
});
