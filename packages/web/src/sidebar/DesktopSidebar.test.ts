import { afterEach, describe, expect, it, vi } from "vitest";
import { readSidebarWidth, visibleSidebarWidth } from "./DesktopSidebar";

describe("desktop sidebar width", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reserves chat space without changing the saved width", () => {
    vi.stubGlobal("localStorage", { getItem: () => "580" });
    expect(visibleSidebarWidth(readSidebarWidth(), 900)).toBe(500);
    expect(visibleSidebarWidth(readSidebarWidth(), 1200)).toBe(580);
  });

  it("bounds drags at both ends", () => {
    expect(visibleSidebarWidth(-50, 1200)).toBe(200);
    expect(visibleSidebarWidth(950, 1200)).toBe(600);
  });

  it.each([null, "invalid", "199", "601"])("ignores invalid storage (%s)", (value) => {
    vi.stubGlobal("localStorage", { getItem: () => value });
    expect(readSidebarWidth()).toBe(264);
  });

  it("works with disabled storage", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("disabled"); } });
    expect(readSidebarWidth()).toBe(264);
  });
});
