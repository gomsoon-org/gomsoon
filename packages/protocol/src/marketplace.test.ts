import { expect, it } from "vitest";
import { marketPicks, marketSearch, MarketCatalogSchema, popularPlugins } from "./marketplace.js";
const entries = Array.from({ length: 32 }, (_, i) => ({
  id: "plug-" + i,
  name: i === 2 ? "Bell" : "Notes " + i,
  author: "dev",
  repository: "dev/test",
  path: "",
  version: "1.0.0",
  commit: "a".repeat(40),
  category: "Group " + (i % 5),
  description: "bell alerts",
  overview: "",
  screenshots: [],
  build: [],
  publishedAt: new Date(i).toISOString(),
  updatedAt: new Date(i).toISOString(),
  counts: { week: 100 - i, month: 102 + i, all: 200, previousWeek: i === 29 || i === 30 ? 0 : 100 },
}));
it("ranks exact names and combines terms across fields", () => {
  expect(marketSearch(entries, "Bell")[0]?.id).toBe("plug-2");
  expect(marketSearch(entries, "DEv alerts plug-29")).toEqual([entries[29]]);
  expect(popularPlugins(entries, "month")[0]?.id).toBe("plug-31");
});
it("rotates without duplicates and includes rising entries", () => {
  const picks = marketPicks(entries, 0);
  expect(new Set(picks).size).toBe(8);
  expect([picks[0], picks[1], picks[4], picks[5]]).toEqual([entries[0], entries[3], entries[6], entries[9]]);
  expect([picks[3], picks[7]]).toEqual([entries[29], entries[30]]);
  expect(marketPicks(entries, 1)[0]).toBe(entries[1]);
  for (let n = 0; n < 32; n++) expect(new Set(marketPicks(entries.slice(0, n))).size).toBe(Math.min(n, 8));
});
it("rejects duplicate IDs, unpinned images and unsafe paths", () => {
  const valid = (...rows: unknown[]) => MarketCatalogSchema.safeParse({ entries: rows, blocked: [] }).success;
  expect(valid(...entries)).toBe(true);
  expect(valid(entries[0], entries[0])).toBe(false);
  for (const path of ["../foo", "foo/.git", "/foo", "a\\b", "x//y"])
    expect(valid({ ...entries[0], path })).toBe(false);
  expect(valid({ ...entries[0], cover: "https://example.org/a" })).toBe(false);
});

it("accepts optional declared permissions and rejects invalid permission entries", () => {
  const parse = (row: unknown) => MarketCatalogSchema.safeParse({ entries: [row], blocked: [] });
  const ok = parse({ ...entries[0], permissions: ["Plugin storage", "Read workspace list"] });
  expect(ok.success).toBe(true);
  if (ok.success) {
    expect(ok.data.entries[0]?.permissions).toEqual(["Plugin storage", "Read workspace list"]);
  }
  expect(parse({ ...entries[0], permissions: [""] }).success).toBe(false);
  expect(parse({ ...entries[0], permissions: ["x".repeat(129)] }).success).toBe(false);
  expect(parse({ ...entries[0], permissions: Array.from({ length: 21 }, (_, i) => `Perm ${i}`) }).success).toBe(false);
});
