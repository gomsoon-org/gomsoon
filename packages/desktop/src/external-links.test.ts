import { describe, expect, it } from "vitest";
import { openOutside } from "./external-links.js";

describe("a link the app's page opens", () => {
  it("goes outside when it is a web or mail address, and never to a window of the app", () => {
    const opened: string[] = [];
    const open = (url: string) => openOutside({ url }, async (next) => void opened.push(next));
    for (const url of ["https://example.com/a", "http://example.com", "file:///etc/hosts", "javascript:alert(1)", "gomsoon://x", "not an address", "mailto:someone@example.com"]) {
      expect(open(url)).toEqual({ action: "deny" });
    }
    expect(opened).toEqual(["https://example.com/a", "http://example.com", "mailto:someone@example.com"]);
  });
});
