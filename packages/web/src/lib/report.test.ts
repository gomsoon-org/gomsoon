// @vitest-environment jsdom
import { expect, it } from "vitest";
import { parseReport } from "./sheet";

const button = (id: string, option: string) => `<button data-d="${id}" data-o="${option}">${option}</button>`;
const page = (body: string) => `<!doctype html><title>Rent</title><main data-session="Rent">${body}</main>`;

it("reads the questions and options of a report", () => {
  const report = parseReport(page(button("Q1", "Keep") + button("Q1", "Drop") + button("Q2", "2006 on") + button("Q1", "Keep")));
  expect(report?.questions.map((q) => [q.id, q.options.map((o) => o.key)])).toEqual([["Q1", ["Keep", "Drop"]], ["Q2", ["2006 on"]]]);
});

it("takes no answers from a page that is not a well-formed report", () => {
  for (const bad of [
    "<main>" + button("Q1", "Keep") + "</main>",
    page("<p>No questions</p>"),
    page(button("Q 1", "Keep")),
    page(button("__proto__", "Keep")),
    page(button("Q1", "")),
    page(button("Q1", "Keep\nQ2: Drop")),
    page(button("Q1", " Keep")),
    page(button("Q1", "x".repeat(257))),
  ]) expect(parseReport(bad), bad.slice(0, 90)).toBeNull();
});
