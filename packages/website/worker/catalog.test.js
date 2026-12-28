import { DatabaseSync } from "node:sqlite";
import { it, expect } from "vitest";
import { counters, serve } from "./catalog.js";

const entry = {
  id: "demo",
  name: "Demo",
  description: "Test",
  author: "abc",
  repository: "abc/repo",
  path: "",
  commit: "a".repeat(40),
  version: "1.0.0",
  category: "Tools",
  overview: "",
  build: [],
  screenshots: [],
  publishedAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};
function store() {
  const db = new DatabaseSync(":memory:");
  return counters((sql, ...args) => db.prepare(sql).all(...args));
}
it("excludes repeated requests and keeps UTC period boundaries", () => {
  const c = store();
  for (const d of [0, 1, 16, 17, 23, 24, 30]) {
    c.record("demo", "same", d * 86400);
    c.record("demo", "same", d * 86400 + 1);
  }
  expect(c.snapshot(30 * 86400).get("demo")).toEqual({ all: 7, month: 6, week: 2, previousWeek: 2 });
});
it("counts only active pinned releases and omits revoked releases", async () => {
  const c = store(),
    source = { entries: [entry], blocked: [] };
  const req = (commit) =>
    new Request(
      "https://gomsoon.com/api/marketplace",
      commit
        ? {
            method: "POST",
            headers: { "cf-connecting-ip": "192.0.2.1", "content-type": "application/json" },
            body: JSON.stringify({ id: entry.id, commit }),
          }
        : {}
    );
  const run = (commit) => serve(req(commit), source, c);
  expect((await run("b".repeat(40))).status).toBe(409);
  expect((await (await run(entry.commit)).json()).entries[0].commit).toBe(entry.commit);
  await run(entry.commit);
  expect((await (await run()).json()).entries[0].counts.all).toBe(1);
  source.blocked.push({ id: entry.id, commit: entry.commit, reason: "removed" });
  expect((await run(entry.commit)).status).toBe(409);
  expect((await (await run()).json()).entries).toEqual([]);
});
