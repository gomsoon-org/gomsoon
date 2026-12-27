import { expect, it } from "vitest";
import { asksForReply } from "./reply-status.js";

it("recognizes direct requests and decision rounds", () => {
  expect(asksForReply("All set. **Should I proceed?**")).toBe(true);
  expect(asksForReply("Please choose one of these.")).toBe(true);
  expect(asksForReply("### **Q3** Which branch?\nA or B\nI recommend B.")).toBe(true);
  expect(asksForReply("\uC774\uB300\uB85C \uD560\uAE4C\uC694?")).toBe(true);
});

it("ignores incidental questions", () => {
  for (const text of ["Why? Here is why.", "Done.\n> Are you sure?", "Done.\n```\nReady?\n```", "Any other questions?", "https://example.org/?"]) {
    expect(asksForReply(text)).toBe(false);
  }
});
