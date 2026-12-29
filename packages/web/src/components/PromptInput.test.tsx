// @vitest-environment jsdom
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftText, type PromptDraft } from "./prompt-choices";
import { PromptInput } from "./PromptInput";

let root: Root;
let node: HTMLElement;
let draft: PromptDraft;
let setDraft: (draft: PromptDraft) => void;
const box = createRef<HTMLTextAreaElement>();

function Harness() {
  [draft, setDraft] = useState<PromptDraft>("");
  return <PromptInput sessionId="s1" provider="claude" textareaRef={box} draft={draft} onChange={setDraft}
    onFiles={() => undefined} sendKey="enter" onSubmit={() => undefined} placeholder="Ask" shortcutHint="hint" />;
}

const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box.current, text);
  box.current!.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  act(() => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});

it("changes no elements of the page while text is typed", async () => {
  await type("h");
  const changes: MutationRecord[] = [];
  const observer = new MutationObserver((records) => { changes.push(...records); });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
  await type("he");
  await type("hello\nthere");
  expect([...changes, ...observer.takeRecords()]).toEqual([]);
  observer.disconnect();
  expect(draftText(draft)).toBe("hello\nthere");
  expect(box.current!.value).toBe("hello\nthere");
});

it("shows text that is set from outside, and empties after sending", async () => {
  await type("typed");
  await act(async () => setDraft("from a\r\nbutton"));
  expect(box.current!.value).toBe("from a\nbutton");
  await act(async () => setDraft(""));
  expect(box.current!.value).toBe("");
});
