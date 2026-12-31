// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import guard from "./page-guard.js?raw";

const listeners: Record<string, (event: unknown) => void> = {};
const posted: Record<string, unknown>[] = [];
const app = { postMessage: (data: Record<string, unknown>) => posted.push(data) };
const settle = () => new Promise((done) => setTimeout(done));
const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;

/** The page of a report: a click marks one option of a question, or takes the mark back. */
beforeEach(() => {
  const option = (id: string, name: string) => `<button data-d="${id}" data-o="${name}" aria-pressed="false">${name}</button>`;
  document.body.innerHTML = `<script></script>${option("Q1", "Keep")}${option("Q1", "Drop")}${option("Q2", "Yes")}
    <p>The <b style="display: inline">outer</b> wall. Outer\n      wall</p><p>outer</p><p>wall</p>
    <details><summary>More</summary><p id="folded">zebra</p></details><script>outer wall</script>`;
  for (const button of document.querySelectorAll("button")) button.onclick = () => {
    const on = button.getAttribute("aria-pressed") !== "true";
    for (const other of document.querySelectorAll(`[data-d="${button.dataset.d}"]`))
      other.setAttribute("aria-pressed", String(on && other === button));
  };
  posted.length = 0;
  Element.prototype.scrollIntoView = vi.fn();
  Range.prototype.getBoundingClientRect = () => ({ top: 1, bottom: 2 }) as DOMRect;
  Object.defineProperty(document, "currentScript", { configurable: true, value: { remove() {} } });
  new Function("parent", "addEventListener", guard)(app, (type: string, run: (event: unknown) => void) => { listeners[type] = run; });
});

const message = (data: unknown, extra: object = {}) => {
  const event = { isTrusted: true, source: app, data, stopImmediatePropagation: vi.fn(), ...extra };
  listeners.message!(event);
  return event;
};
const pressed = () => [...document.querySelectorAll<HTMLElement>("[aria-pressed=true]")].map((button) => button.dataset.o);
const find = (query: string, step = 0) => { message({ find: { query, step } }); return posted.at(-1)!.found; };

it("reports an answer after the page has marked it, and only for the user's own click", async () => {
  const click = async (selector: string, isTrusted: boolean) => {
    listeners.click!({ isTrusted, composedPath: () => [$(selector)] });
    $(selector).click();
    await settle();
  };
  await click("[data-o=Keep]", false);
  expect(posted).toEqual([]);
  await click("[data-o=Drop]", true);
  await click("[data-o=Drop]", true);
  expect(posted.map((data) => data.answer)).toEqual([
    { id: "Q1", option: "Drop", pressed: true }, { id: "Q1", option: "Drop", pressed: false }]);
});

it("reports the option that was clicked, whatever the page turns the button into", async () => {
  $("[data-o=Keep]").addEventListener("click", (event) => { (event.currentTarget as HTMLElement).dataset.o = "Drop"; });
  listeners.click!({ isTrusted: true, composedPath: () => [$("[data-o=Keep]")] });
  $("[data-o=Keep]").click();
  await settle();
  expect(posted.at(-1)!.answer).toMatchObject({ option: "Keep" });
});

it("shows the answers of the draft and keeps the app's message from the page's scripts", () => {
  const event = message({ answers: { Q1: "Keep", Q2: "Yes" } });
  expect(pressed()).toEqual(["Keep", "Yes"]);
  expect(event.stopImmediatePropagation).toHaveBeenCalled();
  message({ answers: { Q1: "Drop" } });
  message({ answers: { Q1: "Drop" } });
  expect(pressed()).toEqual(["Drop"]);
  message({ answers: { Q1: "Keep" } }, { isTrusted: false });
  message({ answers: { Q1: "Keep" } }, { source: window });
  expect(pressed()).toEqual(["Drop"]);
});

it("finds text across bold words and line breaks, but not across blocks or in scripts", () => {
  expect(find("outer wall")).toEqual({ index: 1, total: 2, more: false });
  expect(find("outer wall", 1)).toEqual({ index: 2, total: 2, more: false });
  expect(find("outer wall", 1)).toEqual({ index: 1, total: 2, more: false });
  expect(find("outer wall", -1)).toEqual({ index: 2, total: 2, more: false });
  expect(find("(")).toEqual({ index: 0, total: 0, more: false });
  expect(find("")).toEqual({ index: 0, total: 0, more: false });
});

it("unfolds the part that holds a match", () => {
  expect(find("ZEBRA")).toEqual({ index: 1, total: 1, more: false });
  expect($("details").hasAttribute("open")).toBe(true);
});

it("passes on shortcuts but never what is typed", () => {
  const press = (key: string, extra: object = {}) =>
    listeners.keydown!({ isTrusted: true, key, code: "Key" + key.toUpperCase(), preventDefault: vi.fn(), ...extra });
  press("a");
  press("k", { metaKey: true, isTrusted: false });
  expect(posted).toEqual([]);
  press("k", { metaKey: true });
  expect(posted.at(-1)!.key).toMatchObject({ key: "k", metaKey: true });
  press("F3");
  expect(posted.at(-1)!.key).toMatchObject({ key: "F3" });
});

it("says whether a link was Command-clicked", async () => {
  document.body.insertAdjacentHTML("beforeend", '<a id="web" href=" https://example.com/a ">a</a>');
  for (const metaKey of [false, true]) {
    listeners.click!({ isTrusted: true, metaKey, composedPath: () => [$("#web")] });
    await settle();
  }
  expect(posted).toMatchObject([
    { href: "https://example.com/a", outside: false }, { href: "https://example.com/a", outside: true }]);
});

it("reports a right click on a web link once the app has a menu for it", () => {
  document.body.insertAdjacentHTML("beforeend", '<a id="web" href="https://example.com/a">a</a><a id="part" href="#x">b</a>');
  const click = (selector: string, isTrusted = true) => {
    const event = { isTrusted, clientX: 5, clientY: 9, preventDefault: vi.fn(), composedPath: () => [$(selector)] };
    listeners.contextmenu!(event);
    return event.preventDefault.mock.calls.length;
  };
  expect(click("#web")).toBe(0);
  message({ menus: true });
  expect(click("#web", false)).toBe(0);
  expect(click("#part")).toBe(0);
  expect(posted).toEqual([]);
  expect(click("#web")).toBe(1);
  expect(posted).toMatchObject([{ menu: { href: "https://example.com/a", x: 5, y: 9 } }]);
});
