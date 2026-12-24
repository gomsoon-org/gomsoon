import { describe, expect, it } from "vitest";
import { replyLength } from "./reply-length.js";

describe("the length of the reply being written", () => {
  it("is measured also after a plugin's note landed below it", () => {
    expect(replyLength([{ text: "a long reply" }, { text: "Sent", plugin: { id: "a" } }])).toBe(12);
    expect(replyLength([])).toBe(0);
  });
});
