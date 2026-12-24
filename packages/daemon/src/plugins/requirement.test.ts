import { describe, expect, it } from "vitest";
import { checkRequirement } from "./requirement.js";

describe("checkRequirement", () => {
  it("accepts a version inside the range", () => {
    expect(checkRequirement(">=0.1.0", "0.1.0")).toEqual({ ok: true });
  });

  it("says which version is needed and which one is running", () => {
    expect(checkRequirement(">=0.9.0", "0.2.0")).toEqual({
      ok: false,
      reason: "Needs Gomsoon 0.9.0 or newer. This Mac runs 0.2.0.",
    });
  });

  it("shows other ranges as written", () => {
    expect(checkRequirement("^1.0.0", "0.2.0")).toEqual({
      ok: false,
      reason: "Needs Gomsoon ^1.0.0. This Mac runs 0.2.0.",
    });
  });

  it("counts a prerelease of a newer version as newer", () => {
    expect(checkRequirement(">=0.1.0", "0.2.0-beta.1")).toEqual({ ok: true });
  });

  it.each(["latest", "", "   "])("refuses the range %j", (range) => {
    expect(checkRequirement(range, "0.2.0")).toEqual({
      ok: false,
      reason: `The required Gomsoon version "${range}" is not a version range.`,
    });
  });
});
