// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import type { MarketEntry } from "@gomsoon/protocol/marketplace";
import { loadMarketplace } from "../src/marketplace";

const commit = "a".repeat(40);
const media = `https://raw.githubusercontent.com/example/tools/${commit}/plugins/demo/`;
const entries: MarketEntry[] = Array.from({ length: 10 }, (_, i) => ({
  id: `tool-${i}`, name: `Tool ${i}`, description: `Preview ${i}`, author: "example",
  repository: "example/tools", path: "plugins/demo", commit, version: "1.0.0",
  category: i % 2 ? "Git" : "Alerts", overview: "Show <em>notifications</em>.",
  permissions: i === 0 ? ["Plugin storage", "Read workspace list"] : undefined,
  screenshots: i === 0 ? [media + "preview.png"] : [], build: [],
  publishedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  updatedAt: new Date(Date.UTC(2026, 1, 10 - i)).toISOString(),
  counts: { week: 10 - i, previousWeek: 0, month: 10 + i, all: i === 7 ? 1000 : 100 },
}));

const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const links = (selector: string) => [...document.querySelectorAll(`${selector} a`)].map(a => a.getAttribute("href"));

async function open(query = "", data: unknown = { entries, blocked: [] }, status = 200) {
  history.replaceState(null, "", "/plugins/" + query);
  document.documentElement.innerHTML = readFileSync("dist/plugins/index.html", "utf8");
  const request = vi.fn().mockResolvedValue(Response.json(data, { status }));
  vi.stubGlobal("fetch", request);
  await loadMarketplace();
  return request;
}

afterEach(() => vi.unstubAllGlobals());

test("shows four picks, expands the daily selection, and ranks each time period independently", async () => {
  await open();
  expect(links("#picks")).toHaveLength(4);
  expect(get("#more-picks").textContent).toContain("See all 8");
  get("#more-picks").click();
  expect(new Set(links("#picks")).size).toBe(8);
  get("#more-picks").click();
  expect(links("#picks")).toHaveLength(4);
  expect(links("#new")[0]).toBe("/plugins/?id=tool-9");
  expect(links("#updated")[0]).toBe("/plugins/?id=tool-0");
  expect(links("#popular")[0]).toBe("/plugins/?id=tool-0");
  const period = get<HTMLSelectElement>("#period");
  period.value = "month";
  period.dispatchEvent(new Event("change"));
  expect(links("#popular")[0]).toBe("/plugins/?id=tool-9");
  period.value = "all";
  period.dispatchEvent(new Event("change"));
  expect(links("#popular")[0]).toBe("/plugins/?id=tool-7");
  expect(get("#popular a").textContent).toContain("1,000");
});

test("combines the category and search and recovers from an empty result", async () => {
  await open();
  const query = get<HTMLInputElement>("#query");
  const category = get<HTMLSelectElement>("#category");
  category.value = "Git";
  category.dispatchEvent(new Event("change"));
  expect(links("#results")).toHaveLength(5);
  query.value = "example tool-3";
  query.dispatchEvent(new Event("input"));
  expect(links("#results")).toEqual(["/plugins/?id=tool-3"]);
  category.value = "Alerts";
  category.dispatchEvent(new Event("change"));
  expect(get("#results").textContent).toContain("No plugins");
  get("#clear").click();
  expect(get("#browse").hidden).toBe(false);
  expect(get("#filtered").hidden).toBe(true);
});

test("opens a shared preview with pinned source, report and app links and no install request", async () => {
  const request = await open("?id=tool-0&other=ignored");
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![0]).toBe("/api/marketplace");
  expect(request.mock.calls[0]![1]?.method ?? "GET").toBe("GET");
  expect(get("h1").textContent).toBe("Tool 0");
  const image = get<HTMLImageElement>("#previews img");
  expect(image.src).toBe(media + "preview.png");
  expect(image.compareDocumentPosition(get("#overview")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(get("#overview").textContent).toBe("Show <em>notifications</em>.");
  expect(get("#overview em")).toBeNull();
  expect(get("#permissions").hidden).toBe(false);
  expect(get("#permissions").textContent).toContain("Plugin storage");
  expect(get("#permissions").textContent).toContain("Read workspace list");
  expect(get("#open-app").getAttribute("href")).toBe("gomsoon://plugin/tool-0");
  expect(get<HTMLAnchorElement>("#source").href).toBe(`https://github.com/example/tools/tree/${commit}/plugins/demo`);
  const report = new URL(get<HTMLAnchorElement>("#report").href);
  expect(report.searchParams.get("template")).toBe("plugin-report.yml");
  expect(report.searchParams.get("plugin")).toBe("tool-0");
  expect(report.searchParams.get("commit")).toBe(commit);
  const copy = vi.fn();
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  get("#share").click();
  expect(copy).toHaveBeenCalledWith("https://gomsoon.com/plugins/?id=tool-0");
});

test("omits missing previews and handles unavailable, blocked and empty listings", async () => {
  await open("?id=tool-1");
  expect(document.querySelector("#previews img")).toBeNull();
  for (const id of ["missing", "tool-0"]) {
    await open("?id=" + id, { entries, blocked: [{ id: "tool-0", commit, reason: "Withdrawn" }] });
    expect(document.querySelector('a[href^="gomsoon:"]')).toBeNull();
    expect(get("#notice").textContent).toContain("unavailable");
  }
  await open("", { entries: [], blocked: [] });
  expect(get("#empty").hidden).toBe(false);
  expect(get("#empty").textContent).toContain("No plugins");
  expect(get("#submit").hidden).toBe(false);
});

test("offers a retry after a network error or invalid catalog", async () => {
  for (const status of [503, 200]) {
    const request = await open("", { entries: "broken" }, status);
    expect(get("#retry").hidden).toBe(false);
    request.mockResolvedValueOnce(Response.json({ entries, blocked: [] }));
    get("#retry").click();
    await vi.waitFor(() => expect(links("#picks")).toHaveLength(4));
    expect(get("#retry").hidden).toBe(true);
  }
});
