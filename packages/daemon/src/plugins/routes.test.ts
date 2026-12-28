import { describe, expect, it, vi } from "vitest";
import type { PluginManager } from "./manager.js";
import { handlePluginApi } from "./routes.js";

const body = async () => ({});

describe("plugin routes", () => {
  it("reaches a plugin whose id is the name of another route", async () => {
    const remove = vi.fn(async () => {});
    const answer = await handlePluginApi({ remove } as unknown as PluginManager, "DELETE", "/api/plugins/enabled", body);
    expect(answer?.status).toBe(200);
    expect(remove).toHaveBeenCalledWith("enabled");
  });

  it("keeps actions and a summary for an existing plugin named marketplace", async () => {
    const plugins = {
      marketplace: async () => ({ entries: [], blocked: [] }),
      remove: vi.fn(),
      get: (id: string) => ({ id }),
    } as unknown as PluginManager;
    const path = "/api/plugins/marketplace";
    expect((await handlePluginApi(plugins, "GET", path, body))?.body).toEqual({ entries: [], blocked: [] });
    expect((await handlePluginApi(plugins, "GET", path + "/info", body))?.body).toEqual({ plugin: { id: "marketplace" } });
    await handlePluginApi(plugins, "DELETE", path, body);
    expect(plugins.remove).toHaveBeenCalledWith("marketplace");
  });

  it("rejects client-supplied install sources, setup commands and partial commits", async () => {
    const plugins = { installMarketplace: vi.fn() } as unknown as PluginManager;
    for (const fields of [{ repository: "me/plugins" }, { path: "other" }, { build: [] }, { commit: "abc" }]) {
      const request = async () => ({ id: "counter", commit: "a".repeat(40), ...fields });
      expect((await handlePluginApi(plugins, "POST", "/api/plugins/marketplace/install", request))?.status).toBe(400);
    }
    expect(plugins.installMarketplace).not.toHaveBeenCalled();
  });

  it("sends only as much of a long log as fits through the relay, newest first kept", async () => {
    const entries = Array.from({ length: 500 }, (_, index) => ({
      at: "2026-01-01T00:00:00.000Z",
      stream: "stdout" as const,
      text: `${index} ${"\u0001".repeat(3_000)}`,
    }));
    const answer = await handlePluginApi({ logs: () => entries } as unknown as PluginManager, "GET", "/api/plugins/noisy/logs", body);
    const sent = (answer!.body as { entries: typeof entries }).entries;
    expect(JSON.stringify(answer!.body).length).toBeLessThan(600_000);
    expect(sent.at(-1)).toBe(entries.at(-1));
    expect(sent.length).toBeGreaterThan(10);
  });
});

it("reassembles a large marketplace without fetching a different revision on each page", async () => {
  const catalog = { entries: [{ overview: "A🌙".repeat(230000) }], blocked: [] };
  const marketplace = vi.fn(async () => catalog);
  const manager = { marketplace } as unknown as PluginManager;
  const path = "/api/plugins/marketplace";
  let url = path;
  let text = "";
  do {
    const response = await handlePluginApi(manager, "GET", url, body);
    expect(Buffer.byteLength(JSON.stringify(response!.body))).toBeLessThan(650000);
    const page = response!.body as { chunk: string; next: string | null };
    text += page.chunk;
    url = page.next ? path + "/page/" + page.next : "";
  } while (url);
  expect(JSON.parse(text)).toEqual(catalog);
  expect(marketplace).toHaveBeenCalledTimes(1);
});
