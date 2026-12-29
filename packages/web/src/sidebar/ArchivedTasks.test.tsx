import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ArchivedTasks, groupTasks } from "./ArchivedTasks";

const chat = (id: string, day: number) => ({
  id, title: "Same name", workspaceId: "home",
  archivedAt: `2026-12-${day}T00:00:00Z`, updatedAt: `2026-12-${day}T00:00:00Z`,
});
const rows = groupTasks([chat("a", 12), chat("b", 14), chat("c", 15)],
  [{ id: "home", name: "Store", sessionIds: ["a","b"], archivedAt: chat("a",16).archivedAt }],
  new Map([["home","Store"]]));

it("uses archive membership, then newest conversation, independent of titles", () => {
  expect(rows.map(r => r.chats.map(c => c.id))).toEqual([["b","a"],["c"]]);
});

it("offers one restore per task, search and distinct failure and empty states", () => {
  const view = (error = "", empty = false) => renderToStaticMarkup(
    <ArchivedTasks rows={empty ? [] : rows} back={() => {}} open={() => {}} restore={() => {}} onDeleteChat={() => {}}
      busy={false} error={error} retry={() => {}} loading={false} />);
  expect(view().match(/>Restore</g)).toHaveLength(2);
  expect(view().match(/aria-label="Delete Same name/g)).toHaveLength(3);
  expect(view()).toContain('aria-label="Delete Same name (1/2)"');
  expect(view()).toContain('aria-label="Delete Same name (2/2)"');
  expect(view()).toContain("Search archived tasks");
  expect(view()).toContain("2 chats");
  expect(view("", true)).toContain("No archived tasks");
  expect(view("Offline", true)).toContain("Retry");
});
