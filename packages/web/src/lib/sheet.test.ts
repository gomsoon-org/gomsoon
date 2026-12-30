// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseSheet } from "./sheet";

const example = readFileSync(resolve(__dirname, "../../../../docs/answer-sheet-example.html"), "utf8");
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

function screen(name: string, slot?: number) {
  return `<div class="screen" data-name="${name}"><div class="now"><img src="${png}"></div>
    <div class="row pics"><div class="cell"><span class="key">A</span>
    <button class="shot"><img src="${png}"></button>
    ${slot === undefined ? "" : `<button class="pick" data-q="Q1" data-key="A" data-screen="${slot}"></button>`}
    </div></div></div>`;
}

const comparison = `<main><h1>Layout</h1><section class="q" id="q-Q1">
  <h2><span class="id">Q1</span>Choose</h2>
  <div class="body"><p>One<br>Two</p><ul><li>Three</li></ul></div>
  <ul class="legend"><li><span class="key">A</span><div><strong>Wide</strong>
    <span class="desc">A &amp; B</span></div></li></ul>
  ${screen("Overview")}${screen("Phone", 0)}${screen("Desktop", 1)}
  <div class="rec">Pick A</div><textarea class="memo" data-q="Q1"></textarea></section></main>
  <script id="sheet-data" type="application/json">[{"id":"Q1","hasOptions":true,"screens":["Phone","Desktop"]}]</script>`;

describe("parseSheet", () => {
  it("reads the standalone example, including a memo-only question", () => {
    const sheet = parseSheet(example);
    expect(sheet?.title).toBe("Release preferences");
    expect(sheet?.questions).toMatchObject([
      { id: "Q1", title: "When should we release?", options: [
        { key: "A", label: "Monday", description: "Start of the week" },
        { key: "B", label: "Wednesday", description: "Midweek" },
      ], screens: [] },
      { id: "Q2", options: [], screens: [] },
    ]);
  });

  it("keeps the recommendation badge and a standalone reference image", () => {
    const html = example.replace("Monday", 'Monday <span class="badge">Suggested</span>')
      .replace('<div class="options">', `<figure><figcaption>Today</figcaption><img src="${png}"></figure><div class="options">`);
    const q = parseSheet(html)?.questions[0];
    expect(q?.options[0]?.label).toBe("Monday Suggested");
    expect(q?.screens).toEqual([{ name: "Today", current: png, pick: false, images: {} }]);
  });

  it("preserves reference screens without consuming a choice", () => {
    expect(parseSheet(comparison)?.questions[0]).toEqual({
      id: "Q1", title: "Choose", body: "One\nTwo\n- Three", recommendation: "Pick A",
      options: [{ key: "A", label: "Wide", description: "A & B" }],
      screens: ["Overview", "Phone", "Desktop"].map((name, i) => ({
        name, pick: i > 0, images: { A: png }, current: png,
      })),
    });
  });

  it("does not connect elements, run scripts or import preselected answers", () => {
    const execute = vi.fn();
    customElements.define("sheet-probe", class extends HTMLElement { constructor() { super(); execute(); } });
    const html = example.replace("<main>", `<script>document.body.id='unsafe'</script>
      <sheet-probe></sheet-probe><iframe src="https://example.invalid"></iframe><main>`)
      .replace('aria-pressed="false"', 'aria-pressed="true"')
      .replace("</textarea>", "untrusted</textarea>");
    expect(parseSheet(html)).toEqual(parseSheet(example));
    expect(execute).not.toHaveBeenCalled();
    expect(document.body.id).not.toBe("unsafe");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("rejects other documents, malformed metadata and mismatched controls", () => {
    for (const html of [
      "<main>Ordinary page</main>", "<br>".repeat(100_001) + example, example.replace("sheet-data", "data"),
      example.replace('"id":"Q1"', '"id":"Q2"'), example.replace('"hasOptions":true', '"hasOptions":false'),
      example.replace('"id":"Q1"', '"id":'), example.replaceAll("Q1", "__proto__"),
      example.replaceAll("Q1", "x".repeat(65)), example.replace('data-key="A"', 'data-key="B"'),
      comparison.replace('data-screen="1"', 'data-screen="0"'), comparison.replace('"Phone"', '"Other"'),
    ]) expect(parseSheet(html)).toBeNull();
  });

  it.each(["https://example.invalid/x.png", "javascript:void(0)", "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/png;base64,PHNjcmlwdD4xPC9zY3JpcHQ+", png + "#bad"])("rejects unsafe image %s", (src) => {
    expect(parseSheet(comparison.replace(png, src))).toBeNull();
  });
});
