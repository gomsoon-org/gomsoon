import { describe, expect, it } from "vitest";
import { parseUnifiedDiffLines } from "./diff-parser";

describe("parseUnifiedDiffLines", () => {
  it("extracts hunk headers and tracks old/new line numbers accurately", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 111..222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,4 @@ export function demo() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " return a + b;",
    ].join("\n");

    const lines = parseUnifiedDiffLines(patch);
    const hunk = lines.find((l) => l.kind === "hunk");
    expect(hunk?.text).toContain("@@ -10,3 +10,4 @@");

    const del = lines.find((l) => l.kind === "del");
    expect(del?.oldLine).toBe(11);
    expect(del?.newLine).toBeUndefined();

    const adds = lines.filter((l) => l.kind === "add");
    expect(adds).toHaveLength(2);
    expect(adds[0]?.newLine).toBe(11);
    expect(adds[1]?.newLine).toBe(12);

    const trailingCtx = lines.at(-1);
    expect(trailingCtx?.kind).toBe("ctx");
    expect(trailingCtx?.oldLine).toBe(12);
    expect(trailingCtx?.newLine).toBe(13);
  });
});
