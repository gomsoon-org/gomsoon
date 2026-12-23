import { describe, expect, it } from "vitest";
import { scaledSize, shouldReencode } from "./prepare";

describe("photo preparation", () => {
  it("shrinks the long edge to 2000 pixels and never enlarges", () => {
    expect(scaledSize(4000, 3000, 2000)).toEqual({ width: 2000, height: 1500 });
    expect(scaledSize(1080, 2400, 2000)).toEqual({ width: 900, height: 2000 });
    expect(scaledSize(800, 600, 2000)).toEqual({ width: 800, height: 600 });
    expect(scaledSize(10000, 2, 2000)).toEqual({ width: 2000, height: 1 });
  });

  it("re-encodes only still photos that are too large in pixels or bytes", () => {
    const small = { width: 800, height: 600 };
    const wide = { width: 4000, height: 600 };
    expect(shouldReencode("image/jpeg", 100_000, small)).toBe(false);
    expect(shouldReencode("image/jpeg", 100_000, wide)).toBe(true);
    expect(shouldReencode("image/png", 5_000_000, small)).toBe(true);
    expect(shouldReencode("image/gif", 5_000_000, wide)).toBe(false);
    expect(shouldReencode("application/pdf", 5_000_000, wide)).toBe(false);
  });
});
