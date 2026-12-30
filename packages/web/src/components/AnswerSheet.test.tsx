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
