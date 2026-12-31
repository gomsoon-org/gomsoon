// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePageFind } from "../lib/page-find";
import { fileKey } from "./ChatPanels";
import { FilePanes, FileTabs } from "./FilePanel";
import { MarkdownContent } from "./MarkdownContent";
import { draftText, type PromptDraft } from "./prompt-choices";
import { FilePanelContext, ReplyFiles, SheetContext } from "./ReplyFiles";
import { afterSend } from "../lib/sheet-draft";

const choice = (id: string, option: string) => `<button data-d="${id}" data-o="${option}" aria-pressed="false">${option}</button>`;
const REPORT = `<!doctype html><main data-session="Rent">${choice("Q1", "Keep")}${choice("Q1", "Drop")}${choice("Q2", "2006")}</main>`;
const host = vi.hoisted(() => ({ deviceId: "", fails: false }));
vi.mock("../api", async (load) => ({
  ...(await load<typeof import("../api")>()),
  replyVersion: () => "v1",
  getActiveRemoteHost: () => (host.deviceId ? host : null),
  fetchReplyFile: async (_s: string, _m: string, path: string) => {
    if (host.fails) throw new Error("offline");
    return { type: path.endsWith(".txt") ? "text/plain" : "text/html", text: async () => REPORT };
  },
}));

let el: HTMLElement;
let root: ReturnType<typeof createRoot>;
let draft: PromptDraft;
let setDraft: (draft: PromptDraft) => void;
let setBusy: (busy: boolean) => void;
const path = "/tmp/report.html";

function Fixture({ panel }: { panel: boolean }) {
  const [value, set] = useState<PromptDraft>("");
  const [open, setOpen] = useState<{ messageId: string; path: string }[]>([]);
  const view = open.length ? fileKey(open.at(-1)!) : null;
  const find = usePageFind(view);
  draft = value;
  setDraft = set;
  const [sending, setSending] = useState(false);
  setBusy = setSending;
  return <SheetContext.Provider value={sending ? null : { sessionId: "s", draft: value, onDraftChange: set }}>
    <FilePanelContext.Provider value={panel ? (next) => setOpen([next]) : null}>
      <ReplyFiles sessionId="s" messageId="m"><MarkdownContent text="[Report](</tmp/report.html>) [Log](</tmp/log.txt>)" /></ReplyFiles>
    </FilePanelContext.Provider>
    {view && <FileTabs files={open} tools={["diff"]} view={view} diffCount={2} find={find}
      onView={() => {}} onClose={() => setOpen([])} onClosePanel={() => setOpen([])} />}
    {view && <FilePanes sessionId="s" files={open} view={view} find={find} onWebTab={() => {}} />}
  </SheetContext.Provider>;
}

const frame = () => document.querySelector<HTMLIFrameElement>("iframe")!;
const token = () => /const token = "([^"]+)"/.exec(frame().srcdoc)![1];
const send = (data: object) => act(async () => void window.dispatchEvent(
  new MessageEvent("message", { data: { token: token(), ...data }, source: frame().contentWindow })));
const answer = (id: string, option: string, pressed = true) => send({ answer: { id, option, pressed } });
let posted: { answers?: Record<string, string>; find?: { query: string; step: number } }[];

async function open(panel: boolean, link = 0) {
  await act(async () => root.render(<Fixture panel={panel} />));
  await act(async () => el.querySelectorAll<HTMLButtonElement>(".reply-link")[link]!.click());
  posted = [];
  if (frame()) vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation((message: unknown) => void posted.push(message as never));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("gomsoonDesktop", { localLinks: true });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  Element.prototype.scrollIntoView = () => {};
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
  host.deviceId = "";
  host.fails = false;
});

it("opens a report beside the chat", async () => {
  await open(true);
  expect(document.querySelector("dialog")).toBeNull();
  expect(el.querySelector(".reply-pane iframe")).toBeTruthy();
  expect(el.querySelector(".reply-address")?.textContent).toContain(path);
  expect(el.querySelector(".reply-address [data-local-path]")?.getAttribute("data-local-path")).toBe(path);
});

it("opens a text file of a paired computer there too, without an outside program", async () => {
  vi.stubGlobal("gomsoonDesktop", undefined);
  host.deviceId = "paired";
  await open(true, 1);
  expect(el.querySelector("[data-local-path]")).toBeNull();
  expect(el.querySelector(".reply-pane pre")?.textContent).toBe(REPORT);
});

it("puts an answer of a report in the draft at once and takes it back", async () => {
  await open(true);
  await answer("Q1", "Keep");
  await answer("Q2", "2006");
  expect(draftText(draft)).toBe("Q1: Keep\nQ2: 2006");
  await answer("Q1", "Drop");
  expect(draftText(draft)).toBe("Q1: Drop\nQ2: 2006");
  await answer("Q1", "Drop", false);
  expect(draftText(draft).trim()).toBe("Q2: 2006");
});

it("keeps an answer given while a message is being sent for the next draft", async () => {
  await open(true);
  await act(async () => setBusy(true));
  await answer("Q1", "Keep");
  expect(draftText(draft)).toBe("");
  await act(async () => setBusy(false));
  expect(draftText(draft)).toBe("Q1: Keep");
});

it("says in the chat that a file could not be read, and tries again on the next click", async () => {
  host.fails = true;
  await open(true);
  expect(el.querySelector(".reply-pane")).toBeNull();
  expect(el.querySelector("[role=alert]")?.textContent).toContain("Unable to open");
  host.fails = false;
  await act(async () => el.querySelector<HTMLButtonElement>(".reply-link")!.click());
  expect(el.querySelector(".reply-pane iframe")).toBeTruthy();
});

it("takes only the answers the report offers", async () => {
  await open(true);
  await answer("Q1", "Something else");
  await answer("Q9", "Keep");
  await send({ token: "guess", answer: { id: "Q1", option: "Keep", pressed: true } });
  expect(draftText(draft)).toBe("");
});

it("tells the page what the draft holds, without the token", async () => {
  await open(true);
  await send({ ready: true });
  expect(posted.at(-1)).toEqual({ answers: {} });
  await answer("Q1", "Keep");
  expect(posted.at(-1)).toEqual({ answers: { Q1: "Keep" } });
  await act(async () => setDraft(""));
  expect(posted.at(-1)).toEqual({ answers: {} });
});

it("keeps a sent answer, and starts a new one from another choice", async () => {
  await open(true);
  await answer("Q1", "Keep");
  await act(async () => setDraft(afterSend(draft)));
  await answer("Q1", "Keep", false);
  expect(draftText(draft)).toBe("");
  expect(posted.at(-1)).toEqual({ answers: { Q1: "Keep" } });
  await answer("Q1", "Drop");
  expect(draftText(draft)).toBe("Q1: Drop");
});

it("shows the state of the answers where the message box is out of sight", async () => {
  await open(false);
  const status = () => document.querySelector("dialog .reply-status [role=status]")!.textContent;
  expect(status()).toBe("0 of 2 in draft · Q1, Q2 left");
  await answer("Q1", "Keep");
  expect(status()).toBe("✓ 1 of 2 in draft · Q2 left");
  await act(async () => setDraft(afterSend(draft)));
  expect(status()).toBe("0 of 2 in draft · 1 sent · Q2 left");
  await act(async () => document.querySelector<HTMLButtonElement>(".reply-status button")!.click());
  expect(document.querySelector("dialog")).toBeNull();
});

it("finds in the page with the shortcut, from the tabs and from inside the page", async () => {
  await open(true);
  const chat = vi.fn();
  window.addEventListener("keydown", chat);
  await act(async () => void el.querySelector(".reply-tabs button")!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true })));
  const input = el.querySelector<HTMLInputElement>('input[aria-label="Find in page"]')!;
  expect(document.activeElement).toBe(input);
  expect(chat).not.toHaveBeenCalled();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "wall");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(posted.at(-1)).toEqual({ find: { query: "wall", step: 0 } });
  await send({ found: { index: 1, total: 3, more: false } });
  expect(el.querySelector(".gm-find-count")?.textContent).toBe("1 of 3");
  await send({ key: { key: "g", code: "KeyG", ctrlKey: true } });
  expect(posted.at(-1)).toEqual({ find: { query: "wall", step: 1 } });
  expect(chat).not.toHaveBeenCalled();
  await send({ key: { key: "k", code: "KeyK", ctrlKey: true } });
  expect(chat).toHaveBeenCalledOnce();
  await send({ key: { key: "Escape", code: "Escape" } });
  expect(el.querySelector(".gm-find")).toBeNull();
  expect(posted.at(-1)).toEqual({ find: { query: "", step: 0 } });
  window.removeEventListener("keydown", chat);
});
