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
