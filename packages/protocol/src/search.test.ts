import { expect, it } from "vitest";
import { parseQuery, textRank, filterChat } from "./search.js";

it("combines scoped terms with literal phrases and exclusions", () => {
  const q = parseQuery('from:me project:"my app" is:archived -android "night mode" alerts');
  expect(q.filters.project).toBe("my app");
  expect(textRank("Alerts for night mode", q)).toBeGreaterThan(0);
  expect(textRank("Alerts for night mode Android", q)).toBe(0);
  expect(textRank("Alerts for nightmode", q)).toBe(0);
  expect(filterChat(q,{workspaceName:"My App",provider:"codex",archived:true})).toBe(true);
  expect(filterChat(q,{workspaceName:"My App",provider:"codex"})).toBe(false);
});
it("scores spacing and word order above typos", () => {
  const q=parseQuery("sound playback");
  expect(textRank("Play back sound",q)).toBeGreaterThan(textRank("sound playbck",q));
  expect(textRank("sound playbck",q)).toBeGreaterThan(0);
  expect(textRank("sound only",q)).toBe(0);
});
