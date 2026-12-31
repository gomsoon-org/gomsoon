// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";
import { ReplyFiles } from "./ReplyFiles";

const phone = vi.hoisted(() => ({ native: false }));
vi.mock("@capacitor/core", async (load) => {
  const core = await load<typeof import("@capacitor/core")>();
  return { ...core, Capacitor: { ...core.Capacitor, isNativePlatform: () => phone.native } };
});
vi.mock("../api", async (load) => ({
  ...(await load<typeof import("../api")>()),
  replyVersion: () => "v1",
  getActiveRemoteHost: () => null,
  fetchReplyFile: async () => ({
    type: "text/html",
    text: async () => `<!doctype html><a href="https://example.com/source">Source</a>`,
  }),
}));

let el: HTMLElement;
let root: ReturnType<typeof createRoot>;
const opened = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("open", opened);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
  await act(async () => root.render(
    <ReplyFiles sessionId="s" messageId="m"><MarkdownContent text="[Report](</tmp/report.html>)" /></ReplyFiles>,
  ));
  await act(async () => el.querySelector<HTMLButtonElement>(".reply-link")!.click());
});

afterEach(() => {
  act(() => root.unmount());
  el.remove();
  opened.mockReset();
  phone.native = false;
  vi.unstubAllGlobals();
});

const frame = () => document.querySelector<HTMLIFrameElement>(".reply-viewer iframe")!;
/** The page's guard is the first script. Its token is what tells its messages from the page's own. */
const token = () => /const token = "([^"]+)"/.exec(frame().srcdoc)?.[1];
const send = (data: unknown, source: unknown = frame().contentWindow) =>
  act(() => void window.dispatchEvent(new MessageEvent("message", { data, source: source as Window })));

it("opens a web or mail address clicked in a page outside the app", () => {
  expect(token()).toBeTruthy();
  send({ token: token(), href: "https://example.com/source" });
  send({ token: token(), href: "mailto:someone@example.com" });
  expect(opened.mock.calls).toEqual([
    ["https://example.com/source", "_blank", "noopener,noreferrer"],
    ["mailto:someone@example.com", "_blank", "noopener,noreferrer"],
  ]);
});

it("ignores the page's own messages, other windows and other kinds of address", () => {
  expect(token()).toBeTruthy();
  const href = "https://example.com/source";
  send({ href });
  send({ token: "guess", href });
  send({ token: token(), href }, window);
  for (const bad of ["javascript:alert(1)", "file:///etc/hosts", "gomsoon://x", "/api/x", "//example.com", 7, null])
    send({ token: token(), href: bad });
  send(null);
  expect(opened).not.toHaveBeenCalled();
});

it("never sends the phone app itself to an address a page gives", () => {
  phone.native = true;
  send({ token: token(), href: `https://${location.hostname}:8443/#offer=x` });
  expect(opened).not.toHaveBeenCalled();
  send({ token: token(), href: "https://example.com/source" });
  expect(opened).toHaveBeenCalledOnce();
});

/** Runs the guard as the page would, with a stand-in for the frame's own window. */
function runGuard() {
  const code = /<script>([\s\S]*?)<\/script>/.exec(frame().srcdoc)![1]!;
  const page = document.implementation.createHTMLDocument();
  page.body.innerHTML = `<a id="web" href=" https://example.com/source "><b>Source</b></a><i>Text</i>
    <svg><a xlink:href="https://example.com/chart"><text>Chart</text></a></svg>
    <a id="jump" href="#part%201">Jump</a><p id="part 1"></p>
    <a id="old" href="#named">Old</a><a name="named"></a><a id="up" href="#top">Up</a>`;
  const own = { remove: vi.fn() };
  Object.defineProperty(page, "currentScript", { value: own });
  const posted: unknown[] = [];
  const listeners: Record<string, (event: unknown) => void> = {};
  const scrollTo = vi.fn();
  new Function("parent", "document", "addEventListener", "scrollTo", code)(
    { postMessage: (data: unknown) => posted.push(data) }, page, (type: string, run: (event: unknown) => void) => { listeners[type] = run; }, scrollTo,
  );
  /** `cancel` stands for the page's own handler, which runs after the guard's. */
  const click = async (selector: string, isTrusted = true, cancel = false) => {
    const path: EventTarget[] = [];
    for (let node = page.querySelector(selector); node; node = node.parentElement) path.push(node);
    const event = { isTrusted, composedPath: () => path, defaultPrevented: false };
    listeners.click!(event);
    event.defaultPrevented = cancel;
    const during = page.querySelector(selector)!.closest("a")?.getAttribute("target");
    await new Promise((done) => setTimeout(done));
    return during;
  };
  return { click, posted, own, page, scrollTo };
}

it("reports a link only when the user clicks it, not when a script does", async () => {
  const { click, posted } = runGuard();
  await click("#web b", false);
  await click("i");
  expect(posted).toEqual([]);
  await click("#web b");
  await click("svg text");
  expect(posted).toEqual([
    { token: token(), href: "https://example.com/source" },
    { token: token(), href: "https://example.com/chart" },
  ]);
});

it("leaves a link alone when the page handles the click itself", async () => {
  const { click, posted } = runGuard();
  await click("#web", true, true);
  expect(posted).toEqual([]);
});

it("keeps the frame on its page while a link is clicked, then restores the link", async () => {
  const { click, page } = runGuard();
  expect(await click("#web")).toBe("_blank");
  expect(page.querySelector("#web")!.hasAttribute("target")).toBe(false);
});

it("scrolls to a part of the same page without telling the app", async () => {
  const { click, posted, page, scrollTo } = runGuard();
  const byId = page.getElementById("part 1")!.scrollIntoView = vi.fn();
  const byName = page.getElementsByName("named")[0]!.scrollIntoView = vi.fn();
  await click("#jump");
  await click("#old");
  await click("#up");
  expect(byId).toHaveBeenCalledOnce();
  expect(byName).toHaveBeenCalledOnce();
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
  expect(posted).toEqual([]);
});

it("hides its token and runs before the page, which stays isolated", () => {
  expect(runGuard().own.remove).toHaveBeenCalled();
  const html = frame().srcdoc;
  expect(html.match(/<script>/)?.index).toBeLessThan(html.indexOf("Source</a>"));
  expect(html.indexOf(`content="default-src 'none'`)).toBeLessThan(html.indexOf("<script>"));
  expect(html).toContain(`content="default-src 'none'`);
  expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
});
