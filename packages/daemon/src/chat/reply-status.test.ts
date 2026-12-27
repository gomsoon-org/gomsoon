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

it("recognizes a decision round without question marks before a recommendation", () => {
  expect(asksForReply(`### Q7. Position and size
- **D — Next to New chat**
- **E — Next to the title**
- **F — Top right**

### Q8. Color
- **G** — Gray
- **H** — Blue
- **I** — Mint

**Recommendation: D on desktop, E on mobile, H for color.**
You can choose separately. No changes made yet.`)).toBe(true);
});

it.each(["\uD558\uB098 \uACE8\uB77C\uC918", "\uB458 \uC911 \uD558\uB098\uB97C **\uACE8\uB77C \uC8FC\uC138\uC694**.", "\uC0C9\uC0C1\uC744 \uC120\uD0DD\uD574\uC918!"])(
  "recognizes an unpunctuated Korean choice request: %s",
  text => expect(asksForReply(text)).toBe(true),
);

it.each([
  "### Q1 results\n- Build passed\n- Tests passed",
  "### Q7. Position\n- A — Left\n### Q8. Color\n- B — Blue",
  "A\uC640 B \uC911 \uD558\uB098\uB97C \uACE8\uB77C\uC92C\uC5B4.",
  "Done.\n> \uD558\uB098 \uACE8\uB77C\uC918",
  "Done.\n```\nQ8. Color\n- A — Red\n- B — Blue\n```",
])("ignores reports and examples: %s", text => expect(asksForReply(text)).toBe(false));
