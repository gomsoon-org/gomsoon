import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { batchEvents } from "./event-batch";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const applied: string[][] = [];
  const batch = batchEvents<string>((events) => applied.push(events), (event) => event.startsWith("text"), 50);
  return { applied, batch };
}

it("shows the first piece at once and joins the ones that follow", () => {
  const { applied, batch } = setup();
  batch.push("text 1");
  expect(applied).toEqual([["text 1"]]);
  batch.push("text 2");
  batch.push("text 3");
  expect(applied).toHaveLength(1);
  vi.advanceTimersByTime(50);
  batch.push("text 4");
  expect(applied).toEqual([["text 1"], ["text 2", "text 3"]]);
  vi.advanceTimersByTime(50);
  expect(applied.at(-1)).toEqual(["text 4"]);
});

it("does not hold an event that matters now, and keeps the order", () => {
  const { applied, batch } = setup();
  batch.push("text 1");
  batch.push("text 2");
  batch.push("done");
  expect(applied).toEqual([["text 1"], ["text 2", "done"]]);
  vi.runAllTimers();
  expect(applied).toHaveLength(2);
});

it("hands over what is held when asked to", () => {
  const { applied, batch } = setup();
  batch.push("text 1");
  batch.push("text 2");
  batch.flush();
  expect(applied).toEqual([["text 1"], ["text 2"]]);
  batch.flush();
  expect(applied).toHaveLength(2);
});
