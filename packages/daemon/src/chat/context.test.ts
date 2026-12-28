import { describe, expect, it } from "vitest";
import { UpdateChatSettingsRequestSchema } from "@gomsoon/protocol";
import { acpUsage, claudeUsage, codexUsage, supportsAgyWindow } from "./context.js";

describe("active context", () => {
  it("uses only the last Codex request and rejects unknown limits", () => {
    const usage = { total: { totalTokens: 980000 }, last: { totalTokens: 120100 }, modelContextWindow: 400000 };
    expect(codexUsage(usage)).toMatchObject({ used: 120100, window: 400000, compact: true });
    expect(codexUsage({ ...usage, modelContextWindow: null })).toBeUndefined();
    expect(codexUsage({ ...usage, last: { totalTokens: -2 } })).toBeUndefined();
  });
  it("keeps Claude's working window distinct from its buffer and never returns memory paths", () => {
    const report = { model: "claude-opus-5-6", totalTokens: 120100, rawMaxTokens: 400000, maxTokens: 367000,
      isAutoCompactEnabled: true, autocompactSource: "auto", autoCompactThreshold: 367000,
      memoryFiles: ["private-path"], categories: [
        { kind: "used", name: "Messages", tokens: 47600 },
        { kind: "buffer", name: "Buffer", tokens: 33000 },
        { kind: "free", name: "Free space", tokens: 246900 },
      ] };
    const c = claudeUsage(report, true)!;
    expect(c).toMatchObject({ used: 120100, window: 400000, compact: true, threshold: 367000,
      categories: [{ name: "Messages", tokens: 47600 }] });
    expect(JSON.stringify(c)).not.toContain("private-path");
    expect(c.choices).not.toContain(1000000);
    const measured = { model: report.model, capacity: 1000000, autoWindow: 1000000, account: null };
    expect(claudeUsage(report, true, undefined, measured)?.choices).toContain(1000000);
    expect(claudeUsage({ ...report, model: "other" }, true, undefined, measured)?.choices).not.toContain(1000000);
    expect(claudeUsage(report, true, 1000000)?.choices).toContain(1000000);
    expect(claudeUsage({ ...report, autocompactSource: "env" }, false)?.choices).toEqual([]);
  });
  it("requires a build that applies the override in ACP sessions", () => {
    expect(supportsAgyWindow(undefined)).toBe(false);
    expect(supportsAgyWindow({ version: "1.5.31" })).toBe(false);
    expect(supportsAgyWindow({ version: "1.5.32" })).toBe(true);
    expect(supportsAgyWindow({ version: "1.6.4" })).toBe(true);
  });
  it("keeps an ACP reading read-only without a supported command", () => {
    expect(acpUsage({ used: 0, size: 200000 }, false, false)).toMatchObject({ used: 0, window: 200000, compact: false, choices: [] });
    expect(acpUsage({ used: 10, size: 0 }, false, true)).toBeUndefined();
  });
  it("does not drop a context action or accept a raw CLI argument", () => {
    const change = { contextChange: { id: "reading", value: 300000 } };
    expect(UpdateChatSettingsRequestSchema.parse(change)).toEqual(change);
    expect(UpdateChatSettingsRequestSchema.safeParse({ contextChange: { id: "reading", value: "--flag" } }).success).toBe(false);
  });
});
