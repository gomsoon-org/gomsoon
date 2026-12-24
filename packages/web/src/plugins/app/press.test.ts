import { describe, expect, it } from "vitest";
import { createPressGuard } from "./press.js";

function guard() {
  let time = 10_000;
  const made = createPressGuard<string>(() => time);
  return { ...made, wait: (ms: number) => void (time += ms) };
}

describe("whether a press on a card was meant for it", () => {
  it("takes none on a card that has only just come", () => {
    const at = guard();
    at.came("first");
    at.wait(300);
    expect(at.press(10, 10, "first")).toBe(false);
    at.wait(300);
    expect(at.press(10, 10, "first")).toBe(true);
  });

  it("does not let the second click of a double click reach the card that slid under it", () => {
    const at = guard();
    expect(at.press(100, 600, "second")).toBe(true);
    at.wait(150);
    at.went("second");
    at.wait(30);
    expect(at.press(104, 596, "first")).toBe(false);
    at.wait(500);
    expect(at.press(104, 596, "first")).toBe(true);
  });

  it("waits a moment after a slow answer took the pressed card away", () => {
    const at = guard();
    at.press(100, 600, "second");
    at.wait(900);
    at.went("second");
    at.wait(100);
    expect(at.press(100, 600, "first")).toBe(false);
  });

  it("guards the place of a press made outside the cards", () => {
    const at = guard();
    expect(at.press(100, 600, null)).toBe(true);
    at.wait(180);
    expect(at.press(100, 600, "first")).toBe(false);
  });

  it("leaves alone repeated presses on one card, and presses somewhere else", () => {
    const at = guard();
    for (let i = 0; i < 4; i++) {
      at.wait(100);
      expect(at.press(100, 600, "log")).toBe(true);
    }
    at.wait(100);
    expect(at.press(100, 500, "first")).toBe(true);
  });
});
