import { expect, it } from "vitest";
import { reconcile, selectComputer, type Attention } from "./mac-hosts";

it("never substitutes an online Mac for an unavailable default", () => {
  expect(selectComputer(["local", "home"], null)).toBe("");
  expect(selectComputer(["local", "home"], "home")).toBe("home");
  expect(selectComputer(["local", "office"], "home")).toBe("");
  expect(selectComputer(["local"], null)).toBe("local");
});

const previous: Attention = { pending: [["answered", "chat"]], done: [] };
const rows = [
  { sessionId: "chat", pendingPermissions: [{ id: "new" }] },
  { sessionId: "a", sidebarOutcome: "done" },
  { sessionId: "b", sidebarOutcome: "done" },
  { sessionId: "failed", sidebarOutcome: "failed" },
];
it("reports only unresolved approvals and groups missed completions once", () => {
  const result = reconcile(previous, rows);
  expect(result.approvals).toEqual([["new", "chat"]]);
  expect(result.finished).toBe(2);
  expect(reconcile(result.state, rows)).toMatchObject({ approvals: [], finished: 0 });
  expect(reconcile(null, rows).finished).toBe(0);
});
it("does not confuse overlapping permission IDs between chats", () => {
  expect(
    reconcile(previous, [{ sessionId: "other", pendingPermissions: [{ id: "answered" }] }]).approvals
  ).toEqual([["answered", "other"]]);
});

it("counts a whole task that started and finished offline without repeating old completions", () => {
  const baseline = reconcile(null, [{ sessionId: "old", sidebarOutcome: "done" }]).state;
  const later = [
    { sessionId: "old", sidebarOutcome: "done" },
    { sessionId: "new", sidebarOutcome: "done" },
  ];
  const result = reconcile(baseline, later);
  expect(result.finished).toBe(1);
  expect(reconcile(result.state, later).finished).toBe(0);
});

it("counts a new completed turn in a previously finished chat", () => {
  const early = reconcile(null, [{ sessionId: "x", sidebarOutcome: "done", updatedAt: "first" }]);
  const later = reconcile(early.state, [{ sessionId: "x", sidebarOutcome: "done", updatedAt: "second" }]);
  expect(later.finished).toBe(1);
});
