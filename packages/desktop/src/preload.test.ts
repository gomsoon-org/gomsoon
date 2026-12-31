import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";

/** Vitest does not read .cts files, so this runs the bridge as the build writes it. */
const bridge = ts.transpileModule(readFileSync(new URL("./preload.cts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

it("follows local files only on the user's own click", () => {
  class Element {
    constructor(private readonly names: Record<string, string>) {}
    closest(selector: string) { return /^:is\(.*\) button$/.test(selector) ? this : null; }
    getAttribute(name: string) { return this.names[name] ?? null; }
  }
  let click!: (event: object) => void;
  const send = vi.fn();
  const electron = { contextBridge: { exposeInMainWorld: () => {} }, ipcRenderer: { send, on: () => {} } };
  const page = { addEventListener: (_type: string, listener: typeof click) => { click = listener; } };
  new Function("require", "exports", "window", "Element", bridge)(() => electron, {}, page, Element);
  const sent = (names: Record<string, string>, event: object = {}) => {
    send.mockClear();
    click({ isTrusted: true, metaKey: false, target: new Element(names), ...event });
    return send.mock.calls;
  };
  const path = "/tmp/report.html";
  expect(sent({ "data-local-path": path })).toEqual([["gomsoon:local-link", path]]);
  expect(sent({ "data-reveal-path": path })).toEqual([["gomsoon:reveal-link", path]]);
  expect(sent({ "data-outside-path": path })).toEqual([]);
  expect(sent({ "data-outside-path": path }, { metaKey: true })).toEqual([["gomsoon:local-link", path]]);
  for (const name of ["data-local-path", "data-reveal-path", "data-outside-path"])
    expect(sent({ [name]: path }, { isTrusted: false, metaKey: true })).toEqual([]);
});
