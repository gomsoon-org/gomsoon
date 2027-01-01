// @vitest-environment jsdom
import { ChatSessionStateSchema } from "@gomsoon/protocol";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachmentDrafts } from "../attachments/composer";
import { withoutSentDraft } from "../failed-sends";
import { ChatTimeline } from "./ChatTimeline";
import type { PromptDraft } from "./prompt-choices";

const now = new Date().toISOString();
const reply = "Ship **it now** today.\n\n- Ship it now\n- Wait\n\n```ts\nship();\n```";
const chat = (sessionId: string, extra = {}) =>
  ChatSessionStateSchema.parse({
    sessionId,
    workspaceId: "w",
    provider: "claude",
    title: "Chat",
    cwd: "/repo",
    status: "idle",
    updatedAt: now,
    messages: [
      { id: "u", role: "user", text: "Ship it now?", timestamp: now },
      { id: "a", role: "assistant", text: reply, timestamp: now },
      { id: "b", role: "assistant", text: "Another reply", timestamp: now },
    ],
    ...extra,
  });

let host: HTMLElement;
let root: Root;
let sends: { chat: string; prompt: string; attachmentIds?: string[] }[];
let failing: boolean;

function Fixture({ id, phone, extra, loading = false }: { id: string; phone: boolean; extra?: object; loading?: boolean }) {
  const [drafts, set] = useState<Record<string, PromptDraft>>({ one: "Go ahead.", two: "Other" });
  return (
    <ChatTimeline
      session={chat(id, extra)}
      phone={phone}
      catalogs={[]}
      draft={drafts[id]!}
      onDraftChange={(draft) => set((prev) => ({ ...prev, [id]: draft }))}
      loading={loading}
      sendError={null}
      onSendTurn={async ({ prompt, attachmentIds }) => {
        if (failing) throw new Error("Offline");
        sends.push({ chat: id, prompt, attachmentIds });
        set((prev) => withoutSentDraft(prev, id, prompt));
      }}
      onFollowUp={async () => true}
      onChangeSettings={async () => {}}
      onCancelTurn={async () => {}}
      onRespondPermission={async () => {}}
      onRetryAccount={async () => null}
      onLoadOlder={async () => undefined}
    />
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Range.prototype.getBoundingClientRect = () => new DOMRect(10, 10, 50, 20);
  Element.prototype.scrollIntoView = () => undefined;
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  sends = [];
  failing = false;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  getSelection()!.removeAllRanges();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = (id = "one", phone = false, extra?: object, loading = false) =>
  act(async () => root.render(<Fixture id={id} phone={phone} extra={extra} loading={loading} />));
const message = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((el) => (el.getAttribute("aria-label") ?? el.textContent) === name);
const click = (name: string) => act(async () => button(name)!.click());
const editor = () => host.querySelector<HTMLElement>(".passage-editor");
const box = () => host.querySelector<HTMLTextAreaElement>(".ws-textarea")!;

async function select(from: Node, start: number, to: Node, end: number) {
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, end);
  await act(async () => {
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(400);
  });
}
async function type(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const item = () => message("a").querySelector("li")!;
const selectItem = () => select(item(), 0, item(), item().childNodes.length);
const send = (phone: boolean) =>
  act(async () =>
    host.querySelector<HTMLButtonElement>(phone ? ".phone-disc.send" : ".ws-composer-wrap .ws-btn.primary")!.click());

it.each([false, true])("sends the chosen one of two equal passages once, with the draft (phone=%s)", async (phone) => {
  attachmentDrafts.restore("one", [{ id: "photo", name: "a.png", mimeType: "image/png", size: 1 }]);
  await show("one", phone);
  await selectItem();
  await click("Reply");
  expect(editor()!.textContent).toContain("Ship it now");
  // Beside the second of the two, and not at the first.
  expect(item().contains(editor())).toBe(true);
  expect(button("Add to draft")!.disabled).toBe(true);
  await type(editor()!.querySelector("textarea")!, "Not before Friday.");
  await click("Add to draft");
  expect(editor()).toBeNull();
  expect(box().value).toBe("Go ahead.");
  expect(sends).toEqual([]);

  failing = true;
  await send(phone);
  expect(button("Remove reply")).toBeDefined();
  failing = false;
  await send(phone);
  expect(sends).toEqual([
    { chat: "one", prompt: "> Ship it now\n\nNot before Friday.\n\nGo ahead.", attachmentIds: ["photo"] },
  ]);
  expect(button("Remove reply")).toBeUndefined();
  expect(box().value).toBe("");
});

it("quotes text across formatting as it is shown", async () => {
  await show();
  const first = message("a").querySelector("p")!;
  await select(first, 0, first.querySelector("strong")!.firstChild!, 2);
  await click("Reply");
  expect(editor()!.querySelector("blockquote")!.textContent).toBe("Ship it");
  expect(editor()!.previousElementSibling ?? editor()!.parentElement!.previousElementSibling).toBe(first);
});

it("leaves the draft alone on Cancel and Escape", async () => {
  await show();
  for (const leave of [
    () => click("Cancel"),
    () => act(async () => void editor()!.querySelector("textarea")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))),
  ]) {
    await selectItem();
    await click("Reply");
    await type(editor()!.querySelector("textarea")!, "No");
    await leave();
    expect(editor()).toBeNull();
    expect(box().value).toBe("Go ahead.");
    expect(button("Remove reply")).toBeUndefined();
  }
});

it("edits and removes the pair before sending, keeping the quote read-only", async () => {
  await show();
  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "No");
  await click("Add to draft");
  await click("Edit reply");
  expect(host.querySelector('textarea[aria-label="Quote"]')).toBeNull();
  expect(host.querySelector(".passage-drafts blockquote")!.textContent).toBe("Ship it now");
  await type(host.querySelector('textarea[aria-label="Reply"]')!, "Yes");
  await send(false);
  expect(sends[0]!.prompt).toBe("> Ship it now\n\nYes\n\nGo ahead.");

  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "No");
  await click("Add to draft");
  await click("Remove reply");
  await type(box(), "Just this");
  await send(false);
  expect(sends[1]!.prompt).toBe("Just this");
});

it("keeps the pair in its own chat", async () => {
  await show("one");
  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "No");
  await click("Add to draft");
  await show("two");
  expect(button("Remove reply")).toBeUndefined();
  await send(false);
  expect(sends).toEqual([{ chat: "two", prompt: "Other", attachmentIds: undefined }]);
  await show("one");
  expect(button("Remove reply")).toBeDefined();
});

it("offers a reply only for text within one agent reply", async () => {
  await show();
  const text = (id: string) => message(id).querySelector(".ws-markdown, .ws-user-text")!;
  await select(text("u"), 0, text("u"), 1);
  expect(button("Reply")).toBeUndefined();
  await select(text("a"), 0, text("b"), 1);
  expect(button("Reply")).toBeUndefined();
  // A triple click ends at the start of what comes next.
  await select(text("a").querySelector("p")!, 0, text("a").querySelector("li")!, 0);
  expect(button("Reply")).toBeDefined();
  await act(async () => {
    getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(400);
  });
  expect(button("Reply")).toBeUndefined();
  await show("one", false, { archivedAt: now });
  await selectItem();
  expect(button("Reply")).toBeUndefined();
});

it("waits for the mouse button before it covers the text", async () => {
  await show();
  await act(async () => void item().dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
  await selectItem();
  expect(button("Reply")).toBeUndefined();
  await act(async () => {
    window.dispatchEvent(new MouseEvent("pointerup"));
    vi.advanceTimersByTime(400);
  });
  expect(button("Reply")).toBeDefined();
});

it("copies the selected text and keeps it selected", async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await show();
  await selectItem();
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".passage-tools button")].at(-1)!.click());
  expect(writeText).toHaveBeenCalledWith("Ship it now");
  expect(getSelection()!.toString()).toBe("Ship it now");
});

it("keeps the editor in view when the keyboard takes space, unless the user is elsewhere", async () => {
  const observed = new Map<Element, () => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private run: () => void) {}
    observe(el: Element) { if (el.matches(".ws-scroll")) observed.set(el, this.run); }
    unobserve() {}
    disconnect() {}
  });
  await show("one", true);
  await selectItem();
  observed.clear();
  await click("Reply");
  const revealed: Element[] = [];
  Element.prototype.scrollIntoView = function () { revealed.push(this); };
  const resize = () => act(() => observed.forEach((run) => run()));
  resize();
  expect(revealed.some((el) => el.contains(editor()))).toBe(true);

  revealed.length = 0;
  box().focus();
  resize();
  expect(revealed).toEqual([]);
});

it("continues an added answer at its end", async () => {
  await show();
  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "Not yet.");
  await click("Add to draft");
  await click("Edit reply");
  const field = document.activeElement as HTMLTextAreaElement;
  expect(field.getAttribute("aria-label")).toBe("Reply");
  expect(field.selectionStart).toBe("Not yet.".length);
});

it("keeps an unfinished answer while the chat loads again", async () => {
  await show();
  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "Half an ans");
  await show("one", false, undefined, true);
  expect(button("Add to draft")!.disabled).toBe(true);
  await show();
  expect(editor()!.querySelector("textarea")!.value).toBe("Half an ans");
  expect(button("Add to draft")!.disabled).toBe(false);
});

const streamed = (text: string, extra = {}) => ({
  status: "running",
  messages: [{ id: "a", role: "assistant", text, timestamp: now, streaming: true, ...extra }],
});

it("drops the buttons when the selected text was drawn anew before the tap", async () => {
  await show("one", false, streamed("Name | Value"));
  const text = message("a").querySelector(".ws-markdown p span")!.firstChild!;
  await select(text, 0, text, 4);
  await show("one", false, streamed("Name | Value\n--- | ---\none | 1"));
  expect(message("a").querySelector("table")).not.toBeNull();
  await click("Reply");
  expect(editor()).toBeNull();
  expect(button("Reply")).toBeUndefined();
  expect(box()).not.toBeNull();
});

it("keeps the user typing when the finished reply folds the passage away", async () => {
  const text = "First I look.\n\nDone.";
  const toolCalls = [{ id: "t", name: "Read", status: "done", textOffset: "First I look.".length }];
  await show("one", false, streamed(text, { toolCalls }));
  const passage = message("a").querySelector(".ws-markdown p span")!.firstChild!;
  await select(passage, 0, passage, 5);
  await click("Reply");
  const field = editor()!.querySelector("textarea")!;
  await type(field, "Wait");
  expect(document.activeElement).toBe(field);
  const block = editor()!.parentElement!.previousElementSibling!;
  await show("one", false, { ...streamed(text, { toolCalls, streaming: false }), status: "idle" });
  expect(block.isConnected).toBe(false);
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("Wait");
});

it("does not send while the key that added the answer is still held", async () => {
  await show();
  await selectItem();
  await click("Reply");
  const field = editor()!.querySelector("textarea")!;
  await type(field, "Not yet.");
  const hold = (repeat: boolean) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown",
      { key: "Enter", ctrlKey: true, metaKey: true, repeat, bubbles: true, cancelable: true }));
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown",
      { key: "Enter", repeat: true, bubbles: true, cancelable: true }));
  });
  await hold(false);
  expect(document.activeElement).toBe(box());
  await hold(true);
  expect(sends).toEqual([]);
});

it("sends no pair that lost its answer", async () => {
  await show();
  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "/handoff");
  await click("Add to draft");
  await click("Edit reply");
  const text = host.querySelector<HTMLTextAreaElement>('.passage-fields textarea[aria-label="Reply"]')!;
  const sendButton = () => host.querySelector<HTMLButtonElement>(".ws-composer-wrap .ws-btn.primary")!;
  expect(sendButton().disabled).toBe(false);
  await type(text, " ");
  expect(sendButton().disabled).toBe(true);
  expect(host.querySelector(".passage-drafts")!.textContent).toContain("remove");
  await act(async () => box().dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })));
  expect(sends).toEqual([]);
  await type(text, "No.");
  expect(sendButton().disabled).toBe(false);
});

it("answers the selection as it is at the tap, before the buttons have caught up", async () => {
  await show("one", true);
  await selectItem();
  const text = document.createTreeWalker(item(), NodeFilter.SHOW_TEXT).nextNode()!;
  await act(async () => {
    getSelection()!.setBaseAndExtent(text, 0, text, 4);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await click("Reply");
  expect(editor()!.querySelector("blockquote")!.textContent).toBe("Ship");
});

it("keeps the indentation of selected code", async () => {
  await show("one", false, { messages: [{ id: "a", role: "assistant", text: "```py\nif a:\n    go()\n```", timestamp: now }] });
  const code = message("a").querySelector("pre code")!;
  const nodes = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let node = nodes.nextNode()!;
  while (!node.textContent!.includes("    go")) node = nodes.nextNode()!;
  const at = node.textContent!.indexOf("    go");
  await select(node, at, node, at + 8);
  await click("Reply");
  expect(editor()!.querySelector("blockquote")!.textContent).toBe("    go()");
});

it("brings back a failed message that only looks like the end of an added answer", async () => {
  await show("one", false, {
    status: "error",
    error: "Offline",
    messages: [
      { id: "a", role: "assistant", text: "- Ship it now", timestamp: now },
      { id: "u2", role: "user", text: "Yes", timestamp: now },
    ],
  });
  await type(box(), "");
  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "Yes");
  await click("Add to draft");
  await click("Edit and resend");
  expect(box().value).toBe("Yes");
  expect(button("Remove reply")).toBeDefined();
});

it("marks multiple passages with synced numbers, handles repeated text, restores after chat switch, and retries on failure", async () => {
  await show("one");
  const firstPara = message("a").querySelector("p")!;
  const strong = firstPara.querySelector("strong")!;
  // First comment on "Ship it now" in the paragraph.
  await select(firstPara.firstChild!, 0, strong.firstChild!, 6);
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "First note.");
  await click("Add to draft");

  // Second comment on repeated "Ship it now" in the list item.
  await selectItem();
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "Second note.");
  await click("Add to draft");

  const markers = () => [...host.querySelectorAll<HTMLButtonElement>(".passage-marker")];
  const draftNums = () => [...host.querySelectorAll<HTMLButtonElement>(".passage-drafts .passage-num")];
  expect(markers().map((m) => m.textContent)).toEqual(["1", "2"]);
  expect(draftNums().map((n) => n.textContent)).toEqual(["1", "2"]);

  // Clicking marker 2 highlights draft entry 2 without opening Edit mode.
  await act(async () => markers()[1]!.click());
  const secondItem = host.querySelectorAll<HTMLLIElement>(".passage-drafts li")[1]!;
  expect(secondItem.classList.contains("passage-draft-flash")).toBe(true);
  expect(host.querySelector('.passage-fields textarea[aria-label="Reply"]')).toBeNull();

  // Clicking draft number 2 jumps to the second occurrence (<li>), not the first (<p>).
  const jumped: Element[] = [];
  Element.prototype.scrollIntoView = function () { jumped.push(this); };
  await act(async () => draftNums()[1]!.click());
  expect(jumped.some((el) => item().contains(el))).toBe(true);
  expect(jumped.some((el) => firstPara.contains(el))).toBe(false);

  // Opening a new reply editor on the first paragraph keeps existing markers intact.
  await select(firstPara.firstChild!, 0, strong.firstChild!, 2);
  await click("Reply");
  expect(markers().map((m) => m.textContent)).toEqual(["1", "2"]);
  await click("Cancel");

  // Editing comment 2 changes only pair 2; markers stay synced.
  const editButtons = () => [...host.querySelectorAll<HTMLButtonElement>('.passage-drafts button[aria-label="Edit reply"]')];
  await act(async () => editButtons()[1]!.click());
  await type(host.querySelector<HTMLTextAreaElement>('.passage-fields textarea[aria-label="Reply"]')!, "Updated second.");
  await click("Done editing");
  expect(markers().map((m) => m.textContent)).toEqual(["1", "2"]);
  expect(draftNums().map((n) => n.textContent)).toEqual(["1", "2"]);

  // Switching chats hides markers and entries; returning restores both.
  await show("two");
  expect(markers()).toEqual([]);
  expect(draftNums()).toEqual([]);
  await show("one");
  expect(markers().map((m) => m.textContent)).toEqual(["1", "2"]);
  expect(draftNums().map((n) => n.textContent)).toEqual(["1", "2"]);

  // Removing comment 1 renumbers remaining comment 2 -> 1 in both markers and draft entries.
  const removeButtons = () => [...host.querySelectorAll<HTMLButtonElement>('.passage-drafts button[aria-label="Remove reply"]')];
  await act(async () => removeButtons()[0]!.click());
  expect(markers().map((m) => m.textContent)).toEqual(["1"]);
  expect(draftNums().map((n) => n.textContent)).toEqual(["1"]);
  expect(host.querySelector(".passage-drafts p")!.textContent).toBe("Updated second.");

  // Add a second comment on message "b" so two different comments go out together.
  const msgB = message("b").querySelector(".ws-markdown p span")!.firstChild!;
  await select(msgB, 0, msgB, "Another reply".length);
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "Clarify this.");
  await click("Add to draft");
  expect(markers().map((m) => m.textContent)).toEqual(["1", "2"]);

  // Failed send keeps both pairs and markers for retry.
  failing = true;
  await send(false);
  expect(markers().map((m) => m.textContent)).toEqual(["1", "2"]);
  expect(draftNums().map((n) => n.textContent)).toEqual(["1", "2"]);

  // Retry succeeds once with both comments and free text.
  failing = false;
  await send(false);
  expect(sends).toEqual([
    {
      chat: "one",
      prompt: "> Ship it now\n\nUpdated second.\n\n> Another reply\n\nClarify this.\n\nGo ahead.",
      attachmentIds: undefined,
    },
  ]);
  expect(markers()).toEqual([]);
  expect(draftNums()).toEqual([]);
});

it("marks a comment that spans a code block header without mismatch", async () => {
  await show("one");
  const listItem = item();
  const code = message("a").querySelector("pre code")!;
  await select(listItem.firstChild!, 0, code.firstChild!, 4);
  // Real browsers omit user-select: none (.ws-code-head) from selection.toString().
  const origToString = Selection.prototype.toString;
  vi.spyOn(Selection.prototype, "toString").mockImplementation(function (this: Selection) {
    return origToString.call(this).replace(/ts\s*Copy/g, "");
  });
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(400);
  });
  await click("Reply");
  await type(editor()!.querySelector("textarea")!, "Keep this together.");
  await click("Add to draft");
  expect([...host.querySelectorAll<HTMLButtonElement>(".passage-marker")].map((m) => m.textContent)).toEqual(["1"]);
  expect(host.querySelector<HTMLButtonElement>(".passage-drafts .passage-num")!.disabled).toBe(false);
});
