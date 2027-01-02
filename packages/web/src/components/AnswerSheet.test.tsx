// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backStack } from "../lib/back-stack";
import type { Sheet, Values } from "../lib/sheet";
import { AnswerSheet } from "./AnswerSheet";

const options = ["A", "B", "C"].map(key => ({ key, label: "Option " + key, description: "" }));
const common = { body: "Compare", options, recommendation: "Try A" };
const sheet: Sheet = {
  title: "Layout",
  questions: [
    { ...common, id: "Q1", title: "Compare screens",
      screens: ["Diagram", "Mac", "Phone"].map(name => ({
        name, pick: name !== "Diagram", images: { A: "a.png", B: "b.png", C: "c.png" },
      })) },
    { ...common, id: "Q2", title: "Theme", screens: [] },
    { ...common, id: "Q3", title: "Other", screens: [], options: [] },
  ],
};
const change = vi.fn();
const outer = vi.fn();
let root: Root;
let host: HTMLElement;

function TestSheet() {
  const [values, setValues] = useState<Values>({ Q2: { choices: ["A"], note: "Original", sent: true } });
  return <p onClick={outer}><AnswerSheet sheet={sheet} values={values} onChange={(id, value) => {
    change(id, value);
    setValues({ ...values, [id]: value });
  }} /></p>;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(<TestSheet />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function press(group: string, label: string) {
  const buttons = document.querySelectorAll<HTMLButtonElement>(group + " button");
  const button = [...buttons].find(el => el.textContent?.replace("✓ ", "") === label);
  act(() => button!.click());
}

it("keeps every screen open and excludes the reference group from individual and all toggles", () => {
  expect(host.querySelectorAll('img[loading="lazy"]')).toHaveLength(9);
  expect(host.querySelector('[aria-label="Diagram"] button[aria-pressed]')).toBeNull();
  press('[aria-label="Phone"]', "B");
  expect(change).toHaveBeenLastCalledWith("Q1", { choices: ["", "B"], note: "" });
  press('[aria-label="Mac"]', "C");
  expect(change).toHaveBeenLastCalledWith("Q1", { choices: ["C", "B"], note: "" });
  press("p", "All A");
  expect(change).toHaveBeenLastCalledWith("Q1", { choices: ["A", "A"], note: "" });
  press("p", "All A");
  expect(change).toHaveBeenLastCalledWith("Q1", { choices: ["", ""], note: "" });
  expect(outer).not.toHaveBeenCalled();
});

it("allows independent edits to sent answers and note-only questions", () => {
  expect(host.textContent).toContain("Sent");
  press('[aria-label="Q2 Theme"]', "A");
  expect(change).toHaveBeenLastCalledWith("Q2", { choices: [""], note: "Original" });
  expect(host.textContent).not.toContain("Sent");
  const note = host.querySelector<HTMLTextAreaElement>('[aria-label="Q3 note"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Free text");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(change).toHaveBeenLastCalledWith("Q3", { choices: [], note: "Free text" });
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Q2 note"]')!.value).toBe("Original");
});

it("switches previews without changing answers or replacing the scrolled sheet", () => {
  host.scrollTop = 140;
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="View Mac A"]')!.click());
  press("dialog", "C");
  expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("c.png");
  press("dialog", "Zoom in");
  expect(document.querySelector("dialog img.enlarged")).toBeTruthy();
  act(() => { expect(backStack.back()).toBe(true); });
  expect(document.querySelector("dialog")).toBeNull();
  expect(host.scrollTop).toBe(140);
  expect(change).not.toHaveBeenCalled();
  expect(outer).not.toHaveBeenCalled();
});

it("switches viewer candidates with left and right arrow keys including while zoomed", () => {
  const background = vi.fn();
  window.addEventListener("keydown", background);
  try {
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="View Mac A"]')!.click());
    // Zooming via the header button and keeping focus off the footer buttons.
    press("dialog", "Zoom in");
    expect(document.querySelector("dialog img.enlarged")).toBeTruthy();

    const sendKey = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      act(() => { document.body.dispatchEvent(event); });
      return event;
    };

    const right1 = sendKey("ArrowRight");
    expect(right1.defaultPrevented).toBe(true);
    expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("b.png");
    expect(document.querySelector("dialog img.enlarged")).toBeTruthy();

    sendKey("ArrowRight");
    expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("c.png");

    // Wraps from last back to first, and from first back to last.
    sendKey("ArrowRight");
    expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("a.png");

    sendKey("ArrowLeft");
    expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("c.png");

    // Background keydown listeners should not receive handled arrow keys.
    expect(background).not.toHaveBeenCalled();

    // Modified arrow keys are ignored so shortcuts keep working.
    const modified = sendKey("ArrowRight", { metaKey: true });
    expect(modified.defaultPrevented).toBe(false);
    expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("c.png");
    expect(background).toHaveBeenCalledTimes(1);

    // Syncs focus when a footer candidate button is focused.
    const footerButtons = [...document.querySelectorAll<HTMLButtonElement>("dialog footer button")];
    act(() => footerButtons[2]!.focus());
    expect(document.activeElement).toBe(footerButtons[2]);
    sendKey("ArrowRight");
    expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("a.png");
    expect(document.activeElement).toBe(footerButtons[0]);

    expect(change).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", background);
  }
});

function parseTransform(img: HTMLImageElement) {
  const match = img.style.transform.match(
    /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/,
  );
  if (!match) return { x: 0, y: 0, scale: 1 };
  return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) };
}

function pointer(type: string, init: { pointerId: number; clientX: number; clientY: number; pointerType?: string; button?: number }) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "touch" });
  return event;
}

function mockStageBox(stage: HTMLElement, width = 400, height = 600) {
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON: () => ({}),
  });
}

it("supports continuous two-finger pinch zoom, clamping, panning, and preserves zoom across candidates", () => {
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="View Mac A"]')!.click());
  const stage = document.querySelector<HTMLDivElement>("dialog .answer-photo")!;
  const img = document.querySelector<HTMLImageElement>("dialog .answer-photo img")!;
  mockStageBox(stage, 400, 600);

  // Two fingers start 100px apart around center (200, 300).
  act(() => {
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 1, clientX: 150, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 2, clientX: 250, clientY: 300 }));
    // Spread to 180px apart -> continuous 1.8x zoom.
    stage.dispatchEvent(pointer("pointermove", { pointerId: 2, clientX: 330, clientY: 300 }));
  });
  const afterPinch = parseTransform(img);
  expect(afterPinch.scale).toBeCloseTo(1.8, 2);
  expect(img.classList.contains("enlarged")).toBe(true);
  expect(document.querySelector("dialog header")?.textContent).toContain("Fit");

  // Spread far beyond max -> clamped at 6x.
  act(() => {
    stage.dispatchEvent(pointer("pointermove", { pointerId: 2, clientX: 900, clientY: 300 }));
  });
  expect(parseTransform(img).scale).toBe(6);

  // Lift one finger and drag with the remaining finger -> pans smoothly without jumping.
  const beforePan = parseTransform(img);
  act(() => {
    stage.dispatchEvent(pointer("pointerup", { pointerId: 2, clientX: 900, clientY: 300 }));
    stage.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 180, clientY: 260 }));
  });
  const afterPan = parseTransform(img);
  expect(afterPan.scale).toBe(6);
  expect(afterPan.x).toBeCloseTo(beforePan.x + 30, 1);
  expect(afterPan.y).toBeCloseTo(beforePan.y - 40, 1);

  // Switching candidates keeps the continuous zoom and pan offset.
  press("dialog", "B");
  expect(document.querySelector("dialog img")?.getAttribute("src")).toBe("b.png");
  expect(parseTransform(img)).toEqual(afterPan);

  // Fit button resets back to 1x centered.
  press("dialog", "Fit");
  expect(parseTransform(img)).toEqual({ x: 0, y: 0, scale: 1 });
  expect(img.classList.contains("enlarged")).toBe(false);
});

it("supports trackpad pinch (ctrl+wheel) zoom and double-tap toggle without single-tap misfires", () => {
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="View Mac A"]')!.click());
  const stage = document.querySelector<HTMLDivElement>("dialog .answer-photo")!;
  const img = document.querySelector<HTMLImageElement>("dialog .answer-photo img")!;
  mockStageBox(stage, 400, 600);

  // Single tap does not toggle zoom.
  act(() => {
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 1, clientX: 200, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerup", { pointerId: 1, clientX: 200, clientY: 300 }));
  });
  expect(parseTransform(img).scale).toBe(1);

  // Ctrl+wheel zooms smoothly.
  const wheelIn = new WheelEvent("wheel", {
    bubbles: true, cancelable: true, ctrlKey: true, deltaY: -50, clientX: 200, clientY: 300,
  });
  act(() => { stage.dispatchEvent(wheelIn); });
  expect(wheelIn.defaultPrevented).toBe(true);
  const wheelScale = parseTransform(img).scale;
  expect(wheelScale).toBeGreaterThan(1.2);
  expect(wheelScale).toBeLessThan(3);

  // Double-tap while zoomed resets to 1x.
  const now = vi.spyOn(performance, "now");
  now.mockReturnValue(1000);
  act(() => {
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 3, clientX: 200, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerup", { pointerId: 3, clientX: 200, clientY: 300 }));
  });
  now.mockReturnValue(1150);
  act(() => {
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 4, clientX: 200, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerup", { pointerId: 4, clientX: 200, clientY: 300 }));
  });
  expect(parseTransform(img)).toEqual({ x: 0, y: 0, scale: 1 });

  // Double-tap at 1x zooms in to 2.5x.
  now.mockReturnValue(2000);
  act(() => {
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 5, clientX: 200, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerup", { pointerId: 5, clientX: 200, clientY: 300 }));
  });
  now.mockReturnValue(2150);
  act(() => {
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 6, clientX: 200, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerup", { pointerId: 6, clientX: 200, clientY: 300 }));
  });
  expect(parseTransform(img).scale).toBe(2.5);
  now.mockRestore();
});

it("anchors off-center pinch zoom, clamps pan to rendered image bounds, and resets when pinched back to 1x", () => {
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="View Mac A"]')!.click());
  const stage = document.querySelector<HTMLDivElement>("dialog .answer-photo")!;
  const img = document.querySelector<HTMLImageElement>("dialog .answer-photo img")!;
  mockStageBox(stage, 400, 600);
  // 16:9 landscape screenshot inside a portrait phone stage -> rendered size 400x225 at 1x.
  Object.defineProperty(img, "naturalWidth", { value: 1600, configurable: true });
  Object.defineProperty(img, "naturalHeight", { value: 900, configurable: true });

  // Pinch 2x around right-side focal point (300, 300) -> x should shift by -100 to keep (300, 300) anchored.
  act(() => {
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 1, clientX: 250, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 2, clientX: 350, clientY: 300 }));
    stage.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 200, clientY: 300 }));
    stage.dispatchEvent(pointer("pointermove", { pointerId: 2, clientX: 400, clientY: 300 }));
  });
  const at2x = parseTransform(img);
  expect(at2x.scale).toBeCloseTo(2, 2);
  expect(at2x.x).toBeCloseTo(-100, 1);
  // At 2x, rendered height is 450px < 600px stage height, so vertical pan stays clamped to 0.
  expect(at2x.y).toBe(0);

  // Lift finger 2 and try dragging vertically at 2x -> vertical pan stays 0, horizontal pan clamps at ±200.
  act(() => {
    stage.dispatchEvent(pointer("pointerup", { pointerId: 2, clientX: 400, clientY: 300 }));
    stage.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 700, clientY: 500 }));
  });
  const clampedAt2x = parseTransform(img);
  expect(clampedAt2x.x).toBe(200);
  expect(clampedAt2x.y).toBe(0);

  // Pinching back down below 1x snaps cleanly to identity.
  act(() => {
    stage.dispatchEvent(pointer("pointerup", { pointerId: 1, clientX: 700, clientY: 500 }));
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 3, clientX: 100, clientY: 300 }));
    stage.dispatchEvent(pointer("pointerdown", { pointerId: 4, clientX: 300, clientY: 300 }));
    stage.dispatchEvent(pointer("pointermove", { pointerId: 4, clientX: 150, clientY: 300 }));
  });
  expect(parseTransform(img)).toEqual({ x: 0, y: 0, scale: 1 });
});
