import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** The report's own policy cannot stop its frame from going to another page. Only the app's can. */
it("lets no frame in the app go to another address", () => {
  const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
  expect(policy?.[1]).toBe("frame-src 'none'");
  expect(policy!.index).toBeLessThan(html.indexOf("<script"));
});
