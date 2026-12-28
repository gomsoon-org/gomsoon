import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { authorizeReview, reserve } from "./quota.js";

function ledger() {
  const db = new DatabaseSync(":memory:");
  return { exec: (sql, ...args) => ({ toArray: () => db.prepare(sql).all(...args) }) };
}

it("shares a strict limit across concurrent requests and restarts", async () => {
  const db = ledger();
  const now = Date.parse("2026-12-28T12:59:00Z");
  const calls = await Promise.all(Array.from({length:100}, async () => reserve(db, now)));
  expect(calls.filter(Boolean)).toHaveLength(3);
  expect(reserve(db, now + 60000)).toBe(false);
  expect(reserve(db, now + 86400000)).toBe(true);
});

it("never permits four calls on a 25-hour Melbourne day", () => {
  const db = ledger();
  const midnight = Date.parse("2026-04-05T00:00:00+11:00");
  for (let i=0;i<3;i++) expect(reserve(db, midnight)).toBe(true);
  expect(reserve(db, midnight + 86400000)).toBe(false);
  expect(reserve(db, midnight + 90000000)).toBe(true);
});

it("stays under 100 even for a full 31-day month", () => {
  const db = ledger();
  let accepted = 0;
  for (let day=0;day<31;day++) {
    for (let i=0;i<9;i++) if (reserve(db, Date.UTC(2026,11,day+1))) accepted++;
  }
  expect(accepted).toBe(93);
});

it("rejects missing credentials and invalid methods without consuming slots", () => {
  const db = ledger();
  const post = new Request("https://example.org", { method: "POST", headers: { Authorization: "Bearer fixture" } });
  expect(authorizeReview(post, undefined, db).status).toBe(403);
  expect(authorizeReview(post, "wrong", db).status).toBe(403);
  expect(authorizeReview(new Request(post.url, { headers: post.headers }), "fixture", db).status).toBe(403);
  for (const status of [200, 200, 200, 429]) expect(authorizeReview(post, "fixture", db).status).toBe(status);
});

it("enforces the monthly ceiling independently and resets in Melbourne", () => {
  const db = ledger();
  reserve(db, Date.UTC(2026, 11, 1));
  for (let i = 0; i < 98; i++) db.exec("INSERT INTO review_slots SELECT * FROM review_slots LIMIT 1").toArray();
  expect(reserve(db, Date.parse("2026-12-31T12:59:59Z"))).toBe(false);
  expect(reserve(db, Date.parse("2026-12-31T13:00:00Z"))).toBe(true);
});
