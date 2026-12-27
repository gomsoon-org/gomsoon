import { expect, it } from "vitest";
import { menuPosition } from "./menu-position";

it("opens above the attachment button when the menu fits", () => {
  expect(menuPosition({ top: 180, bottom: 216 }, 120, 390)).toEqual({ bottom: 216, maxHeight: 166 });
});

it("opens below a button near the top of a short viewport", () => {
  expect(menuPosition({ top: 48, bottom: 84 }, 120, 300)).toEqual({ top: 90, maxHeight: 202 });
});

it("gives a long list the larger side with room to scroll", () => {
  expect(menuPosition({ top: 200, bottom: 236 }, 600, 340)).toEqual({ bottom: 146, maxHeight: 186 });
});
