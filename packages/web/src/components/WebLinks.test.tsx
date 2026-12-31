// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePageFind } from "../lib/page-find";
import { fileKey, openFile, openWebTab, readLayout, updateWebTab, type WebTab } from "./ChatPanels";
import { FilePanes, FileTabs } from "./FilePanel";
import { MarkdownContent } from "./MarkdownContent";
import { FilePanelContext, ReplyFiles, WebPanelContext } from "./ReplyFiles";

vi.mock("../api", async (load) => ({
  ...(await load<typeof import("../api")>()),
  replyVersion: () => "v1",
  getActiveRemoteHost: () => null,
  fetchReplyFile: async () => ({ type: "text/html", text: async () => `<!doctype html><a href="https://example.com/r">R</a>` }),
}));

const URL_A = "https://example.com/a", REPORT = "/tmp/report.html";
let el: HTMLElement;
let root: ReturnType<typeof createRoot>;
let kept: Map<string, string>;
const outside = vi.fn(), copy = vi.fn(async () => {});

function Fixture({ href = URL_A }: { href?: string }) {
  const [layout, setLayout] = useState(() => readLayout("none"));
  const [count, setCount] = useState(0);
  const view = layout.files.length ? layout.view : null;
  const find = usePageFind(null);
  const patch = (next: object) => setLayout(old => ({ ...old, ...next }));
  return <WebPanelContext.Provider value={url => { setCount(count + 1); patch(openWebTab(layout, { id: `w${count}`, url })); }}>
    <FilePanelContext.Provider value={file => patch(openFile(layout, file))}>
      <ReplyFiles sessionId="s" messageId="m"><MarkdownContent text={`[Docs](${href}) [Report](<${REPORT}>)`} /></ReplyFiles>
      {view && <FileTabs files={layout.files} tools={[]} view={view} diffCount={0} find={null}
        onView={next => patch({ view: next })} onClose={() => {}} onClosePanel={() => {}} />}
      {view && <FilePanes sessionId="s" files={layout.files} view={view} find={find}
        onWebTab={(key: string, change: Partial<WebTab>) => setLayout(old => ({ ...old, ...updateWebTab(old, key, change) }))} />}
    </FilePanelContext.Provider>
  </WebPanelContext.Provider>;
}

beforeEach(async () => {
  kept = new Map();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("open", outside);
  vi.stubGlobal("gomsoonDesktop", { localLinks: true, webTabs: { onOpen: () => () => {} } });
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
  Element.prototype.scrollIntoView = () => {};
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
  await act(async () => root.render(<Fixture />));
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  outside.mockReset();
  copy.mockClear();
  vi.unstubAllGlobals();
});

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button, [role=menuitem]")]
  .find(item => (item.getAttribute("aria-label") ?? item.textContent)!.includes(name))!;
const mouse = (target: Element, type: string, init: MouseEventInit = {}) =>
  act(async () => void target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init })));
const link = () => $("a.ws-link");
const view = () => $("webview") as HTMLElement & Record<string, unknown>;
const address = () => $<HTMLInputElement>('input[aria-label="Address"]');
/** The tag's own methods, which only Electron has. */
const tag = (type: string, detail: object = {}) => act(async () => void view().dispatchEvent(Object.assign(new Event(type), detail)));
async function openPage() {
  await mouse(link(), "click");
  Object.assign(view(), { canGoBack: () => true, canGoForward: () => false, goBack: vi.fn(), goForward: vi.fn(), reload: vi.fn(), stop: vi.fn() });
}
async function type(text: string, key: string) {
  await act(async () => {
    address().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(address(), text);
    address().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => void address().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
}

it("opens a web link beside the chat, and a Command-click outside", async () => {
  await mouse(link(), "click", { metaKey: true });
  expect(document.querySelector("webview")).toBeNull();
  await openPage();
  expect(view().getAttribute("src")).toBe(URL_A);
  expect(view().getAttribute("partition")).toBe("persist:web-tabs");
  expect(view().hasAttribute("nodeintegration")).toBe(false);
  expect(address().value).toBe(URL_A);
  await mouse(link(), "click");
  expect(document.querySelectorAll("webview")).toHaveLength(1);
});

it("leaves links to the default browser when the user turned the panel off, and still offers it", async () => {
  kept.set("gomsoon.webLinks", "browser");
  await mouse(link(), "click");
  expect(document.querySelector("webview")).toBeNull();
  await mouse(link(), "contextmenu");
  await mouse(named("Open in Gomsoon"), "click");
  expect(view().getAttribute("src")).toBe(URL_A);
});

it("offers both places and a copy on a right click", async () => {
  await mouse(link(), "contextmenu", { clientX: 10, clientY: 20 });
  expect([...document.querySelectorAll("[role=menuitem]")].map(item => item.textContent)).toEqual([
    "Open in Gomsoon", "Open in default browser⌘ click", "Copy link"]);
  expect(document.activeElement).toBe(named("Open in Gomsoon"));
  await mouse(named("Open in default browser"), "click");
  expect(outside).toHaveBeenCalledExactlyOnceWith(URL_A, "_blank", "noopener,noreferrer");
  expect(document.querySelector("[role=menu]")).toBeNull();
  await mouse(link(), "contextmenu");
  await mouse(named("Copy link"), "click");
  expect(copy).toHaveBeenCalledExactlyOnceWith(URL_A);
});

it("moves through the menu with the keys and closes it with Escape or a click elsewhere", async () => {
  const press = (key: string) => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  await mouse(link(), "contextmenu");
  await press("ArrowUp");
  expect(document.activeElement).toBe(named("Copy link"));
  await press("ArrowDown");
  expect(document.activeElement).toBe(named("Open in Gomsoon"));
  await press("Escape");
  expect(document.querySelector("[role=menu]")).toBeNull();
  await mouse(link(), "contextmenu");
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  await act(async () => void document.activeElement!.dispatchEvent(tab));
  expect(document.querySelector("[role=menu]")).toBeNull();
  expect(tab.defaultPrevented).toBe(false);
  await mouse(link(), "contextmenu");
  await act(async () => (document.activeElement as HTMLElement).blur());
  expect(document.querySelector("[role=menu]")).toBeNull();
});

it("keeps the browser's own menu where the app has no web tabs", async () => {
  vi.stubGlobal("gomsoonDesktop", undefined);
  await act(async () => root.render(<Fixture key="again" />));
  await mouse(link(), "contextmenu");
  expect(document.querySelector("[role=menu]")).toBeNull();
});

it("offers the file actions on a report, for the desktop bridge to run", async () => {
  const report = () => $(".reply-link");
  await mouse(report(), "contextmenu");
  expect([...document.querySelectorAll("[role=menuitem]")].map(item => item.textContent)).toEqual([
    "Open beside chat", "Open in default browser⌘ click", "Copy path", "Show in Finder"]);
  expect(named("Open in default browser").getAttribute("data-local-path")).toBe(REPORT);
  expect(named("Show in Finder").getAttribute("data-reveal-path")).toBe(REPORT);
  await mouse(named("Copy path"), "click");
  expect(copy).toHaveBeenCalledExactlyOnceWith(REPORT);
  expect(report().getAttribute("data-outside-path")).toBe(REPORT);
  await mouse(report(), "click", { metaKey: true });
  expect(document.querySelector("iframe")).toBeNull();
  await mouse(report(), "contextmenu");
  await mouse(named("Open beside chat"), "click");
  expect(document.querySelector("iframe")).toBeTruthy();
});

it("goes to a typed address and says when it is not one", async () => {
  await openPage();
  await type("example.org/x", "Enter");
  expect(view().getAttribute("src")).toBe("https://example.org/x");
  await type("javascript:alert(1)", "Enter");
  expect(view().getAttribute("src")).toBe("https://example.org/x");
  expect($(".reply-pane [role=alert]").textContent).toContain("web address");
  await type("half typed", "Escape");
  expect(address().value).toBe("https://example.org/x");
  expect(document.querySelector(".reply-pane [role=alert]")).toBeNull();
});

it("follows the page in the address, the tab and the buttons", async () => {
  await openPage();
  expect(named("Back").hasAttribute("disabled")).toBe(true);
  await tag("did-navigate", { url: "https://example.com/b" });
  await tag("did-navigate-in-page", { url: "https://example.com/b#2", isMainFrame: true });
  await tag("did-navigate-in-page", { url: "https://ads.example/", isMainFrame: false });
  await tag("page-title-updated", { title: "Page B" });
  await tag("did-stop-loading");
  expect(address().value).toBe("https://example.com/b#2");
  expect($('.reply-tab-list [aria-pressed="true"]').textContent).toBe("Page B");
  expect(named("Back").hasAttribute("disabled")).toBe(false);
  expect(named("Forward").hasAttribute("disabled")).toBe(true);
  expect(view().getAttribute("src")).toBe(URL_A);
  await mouse(named("Back"), "click");
  expect(view().goBack).toHaveBeenCalledOnce();
  await mouse(named("Copy address"), "click");
  expect(copy).toHaveBeenCalledExactlyOnceWith("https://example.com/b#2");
  await mouse($('.reply-address [aria-label="Open externally"]'), "click");
  expect(outside).toHaveBeenCalledExactlyOnceWith("https://example.com/b#2", "_blank", "noopener,noreferrer");
});

it("says that a page did not load, but not that a load was replaced", async () => {
  await openPage();
  await tag("page-title-updated", { title: "Page A" });
  await tag("did-fail-load", { errorCode: -3, isMainFrame: true, validatedURL: "https://example.com/x", errorDescription: "ERR_ABORTED" });
  await tag("did-fail-load", { errorCode: -105, isMainFrame: false, validatedURL: "https://ads.example/", errorDescription: "ERR" });
  expect(document.querySelector(".reply-pane [role=alert]")).toBeNull();
  await tag("did-fail-load", { errorCode: -105, isMainFrame: true, validatedURL: "https://nowhere.example/", errorDescription: "ERR_NAME_NOT_RESOLVED" });
  expect($(".reply-pane [role=alert]").textContent).toContain("ERR_NAME_NOT_RESOLVED");
  expect(address().value).toBe("https://nowhere.example/");
  expect($('.reply-tab-list [aria-pressed="true"]').textContent).toBe("nowhere.example");
  await mouse(named("Try again"), "click");
  expect(view().getAttribute("src")).toBe("https://nowhere.example/");
  expect(document.querySelector(".reply-pane [role=alert]")).toBeNull();
});

it("offers the same menu on a link inside the page and inside a report", async () => {
  await openPage();
  await tag("context-menu", { params: { x: 5, y: 6, linkURL: "" } });
  await tag("context-menu", { params: { x: 5, y: 6, linkURL: "file:///etc/hosts" } });
  expect(document.querySelector("[role=menu]")).toBeNull();
  view().getBoundingClientRect = () => ({ left: 300, top: 100 }) as DOMRect;
  await tag("context-menu", { params: { x: 305, y: 106, linkURL: "https://example.com/next" } });
  // Electron counts from the corner of the window.
  expect($(".link-menu").style).toMatchObject({ left: "305px", top: "106px" });
  await mouse(named("Open in Gomsoon"), "click");
  expect(document.querySelectorAll("webview")).toHaveLength(2);

  await mouse($(".reply-link"), "click");
  const frame = $<HTMLIFrameElement>("iframe");
  const token = /const token = "([^"]+)"/.exec(frame.srcdoc)![1];
  const send = (data: object) => act(async () => void window.dispatchEvent(
    new MessageEvent("message", { data: { token, ...data }, source: frame.contentWindow })));
  await send({ menu: { href: "file:///etc/hosts", x: 1, y: 2 } });
  await send({ menu: { href: "https://example.com/r", x: "1", y: 2 } });
  expect(document.querySelector("[role=menu]")).toBeNull();
  await send({ menu: { href: "https://example.com/r", x: 1, y: 2 } });
  await mouse(named("Copy link"), "click");
  expect(copy).toHaveBeenCalledExactlyOnceWith("https://example.com/r");
  await send({ href: "https://example.com/r", outside: true });
  expect(outside).toHaveBeenCalledExactlyOnceWith("https://example.com/r", "_blank", "noopener,noreferrer");
  await send({ href: "https://example.com/r" });
  expect(document.querySelectorAll("webview")).toHaveLength(3);
  expect(outside).toHaveBeenCalledOnce();
});

it("keeps a page loaded while another tab is on view", async () => {
  await openPage();
  await mouse($(".reply-link"), "click");
  expect($("iframe")).toBeTruthy();
  expect(view().closest("section")!.hidden).toBe(true);
  expect(fileKey({ id: "w0", url: URL_A })).toBe("web:w0");
});

it("keeps the menu about the link that was clicked while the reply grows", async () => {
  await mouse(link(), "contextmenu");
  await act(async () => root.render(<Fixture href={URL_A + "/longer"} />));
  await mouse(named("Copy link"), "click");
  expect(copy).toHaveBeenCalledExactlyOnceWith(URL_A);
});

it("shows the page's own address again when the user leaves a half typed one", async () => {
  await openPage();
  await type("example.org/half", "x");
  expect(address().value).toBe("example.org/half");
  await act(async () => {
    address().blur();
    await new Promise(done => setTimeout(done));
  });
  expect(address().value).toBe(URL_A);
});
