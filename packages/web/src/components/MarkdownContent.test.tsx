import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";

const path = "/tmp/designs/public/preview.html";
const link = `[📱 Compare designs](<${path}>)`;

afterEach(() => { vi.unstubAllGlobals(); });

it("renders a bold local link as a desktop file button", () => {
  vi.stubGlobal("gomsoonDesktop", { localLinks: true });
  const html = renderToStaticMarkup(<MarkdownContent text={`**${link}**`} />);
  expect(html).toContain("<strong><button");
  expect(html).toContain(`data-local-path="${path}">📱 Compare designs</button></strong>`);
});

it("keeps emphasized local links inert when local links are disabled", () => {
  vi.stubGlobal("gomsoonDesktop", { localLinks: true });
  const html = renderToStaticMarkup(<MarkdownContent text={`**${link}**`} localLinks={false} />);
  expect(html).toContain(`<code>${path}</code>`);
  expect(html).not.toContain("data-local-path");
});

it("renders italic web links but leaves inline code literal", () => {
  const html = renderToStaticMarkup(<MarkdownContent text="*[docs](https://example.com)* and `[docs](https://example.com)`" />);
  expect(html).toContain('<em><a href="https://example.com/"');
  expect(html).toContain(">[docs](https://example.com)</code>");
});
