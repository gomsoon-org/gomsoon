import { describe, expect, it } from "vitest";
import { createRefresher } from "./useRequest.js";

describe("asking again when a plugin has news", () => {
  it("lets the answer under way arrive, then asks once for all the news since", () => {
    let asked = 0;
    const refresher = createRefresher(() => (asked += 1));
    refresher.news();
    expect(asked).toBe(1);
    refresher.started();
    for (let i = 0; i < 5; i++) refresher.news();
    expect(asked).toBe(1);
    refresher.answered();
    expect(asked).toBe(2);
    refresher.started();
    refresher.answered();
    expect(asked).toBe(2);
  });

  it("asks at once after a question was dropped for another", () => {
    let asked = 0;
    const refresher = createRefresher(() => (asked += 1));
    refresher.started();
    refresher.dropped();
    refresher.news();
    expect(asked).toBe(1);
  });
});
