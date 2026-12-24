import { describe, expect, it, vi } from "vitest";
import { createBackStack } from "./back-stack";

describe("back stack", () => {
  it("reports that nothing is left to close when it is empty", () => {
    expect(createBackStack().back()).toBe(false);
  });

  it("closes only the layer opened last", () => {
    const stack = createBackStack();
    const settings = vi.fn();
    const drawer = vi.fn();
    stack.open(settings);
    stack.open(drawer);

    expect(stack.back()).toBe(true);
    expect(drawer).toHaveBeenCalledTimes(1);
    expect(settings).not.toHaveBeenCalled();
  });

  it("moves on to the layer below once the top one is removed", () => {
    const stack = createBackStack();
    const settings = vi.fn();
    stack.open(settings);
    const closeDrawer = stack.open(vi.fn());
    closeDrawer();

    expect(stack.back()).toBe(true);
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("keeps the other layers when a lower one closes first", () => {
    const stack = createBackStack();
    const closeTab = stack.open(vi.fn());
    const menu = vi.fn();
    stack.open(menu);
    closeTab();

    stack.back();
    expect(menu).toHaveBeenCalledTimes(1);
  });

  it("removes a layer only once", () => {
    const stack = createBackStack();
    const first = vi.fn();
    stack.open(first);
    const closeSecond = stack.open(vi.fn());
    closeSecond();
    closeSecond();

    expect(stack.back()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
  });
});
