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
  "Q: Why did the build fail?\nA: Missing dependency.",
  "\uC644\uB8CC\uD588\uC2B5\uB2C8\uB2E4. \uB354 \uAD81\uAE08\uD55C \uC810\uC774 \uC788\uC73C\uBA74 \uC54C\uB824 \uC8FC\uC138\uC694.",
  "\uC218\uC815\uD588\uC2B5\uB2C8\uB2E4. \uCD94\uAC00\uB85C \uD544\uC694\uD558\uC2DC\uBA74 \uB9D0\uC500\uD574 \uC8FC\uC138\uC694.",
])("ignores reports and examples: %s", text => expect(asksForReply(text)).toBe(false));

it("recognizes interview-me Q/GUESS blocks including inside blockquotes", () => {
  expect(asksForReply(`> **Q:** worktree\uC5D0 \uC788\uB358 \uC138\uC158\uB4E4\uC744 \uC62E\uAE38 \uB54C \uC0C1\uC704 \uD504\uB85C\uC81D\uD2B8 \uC544\uB798\uB85C \uD569\uCE58\uBA74 \uB420\uAE4C\uC694?
>
> **GUESS:** \uADF8\uB807\uAC8C \uD558\uB294 \uAC78 \uC120\uD638\uD558\uC2E4 \uAC70\uB77C\uACE0 \uCD94\uC815\uD569\uB2C8\uB2E4.
>
> (\uD639\uC2DC \uC0B4\uC544 \uC788\uB294 active worktree 15\uAC1C\uB3C4 \uD569\uCE58\uACE0 \uC2F6\uC73C\uC2E0\uC9C0, \uADF8\uB300\uB85C \uB450\uB294 \uAC8C \uB9DE\uB294\uC9C0 \uC54C\uB824 \uC8FC\uC138\uC694.)`)).toBe(true);

  expect(asksForReply(`HYPOTHESIS: You want a tracker.
CONFIDENCE: ~50%

Q: Who is this for
GUESS: Just yourself, since you mentioned your own workflow.`)).toBe(true);
});

it("recognizes longer grilling rounds, parenthesized questions, and Korean reply requests", () => {
  expect(asksForReply(`\u2753 **Q1** - **\uC0C8\uB85C \uB05D\uB098\uB294 \uB2F5\uBCC0\uBD80\uD130\uB9CC \uC801\uC6A9\uD560\uAE4C\uC694?**
- A: \uC0C8\uB85C \uB05D\uB098\uB294 \uB2F5\uBCC0\uBD80\uD130\uB9CC \uC801\uC6A9
- B: \uAE30\uC874 Idle \uCC44\uD305\uB3C4 \uC7AC\uAC80\uC0AC
\u27A1\uFE0F Q1 \uCD94\uCC9C: A

Line 1
Line 2
Line 3
Line 4
Line 5
Line 6
Line 7
Line 8
Line 9
Line 10`)).toBe(true);

  expect(asksForReply("(\uC774\uB300\uB85C \uC9C4\uD589\uD560\uAE4C\uC694?)")).toBe(true);
  expect(asksForReply("(\uC5B4\uB290 \uCABD\uC774 \uB9DE\uB294\uC9C0 \uC54C\uB824 \uC8FC\uC138\uC694.)")).toBe(true);
  expect(asksForReply("\uC6D0\uD558\uC2DC\uB294 \uBC29\uC2DD\uC744 \uB2F5\uD574 \uC8FC\uC138\uC694.")).toBe(true);
  expect(asksForReply("\uC774 \uBC29\uD5A5\uC73C\uB85C \uAC08\uC9C0 \uD655\uC778 \uBD80\uD0C1\uB4DC\uB9BD\uB2C8\uB2E4.")).toBe(true);
  expect(asksForReply("/tmp/grilling/sidebar/round-1.html\n- Q1: \uC801\uC6A9 \uBC94\uC704")).toBe(true);
});
