import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ReplyFiles } from "./ReplyFiles";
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

it("renders paired reply links and stacked image controls, but not in shared chats", () => {
  const text = `**${link}**\n\n![One](</tmp/a b.jpg>)\n![Two](/tmp/c.png)`;
  const render = (allowed: boolean) => renderToStaticMarkup(
    <ReplyFiles sessionId="chat" messageId="reply">
      <MarkdownContent text={text} localLinks={allowed} />
    </ReplyFiles>,
  );
  expect(render(true).match(/<button/g)).toHaveLength(3);
  expect(render(true).match(/class="reply-photo"/g)).toHaveLength(2);
  expect(render(true)).not.toContain("!</span>");
  expect(render(false)).not.toContain("<button");
});

it("renders file:// links as clickable desktop local buttons and keeps them inert when disabled", () => {
  vi.stubGlobal("gomsoonDesktop", { localLinks: true });
  const text = "- Sheet: [round-1.html](file:///tmp/grilling/cli-session-import/round-1.html)";
  const html = renderToStaticMarkup(<MarkdownContent text={text} />);
  expect(html).toContain('data-local-path="/tmp/grilling/cli-session-import/round-1.html">round-1.html</button>');
  const disabled = renderToStaticMarkup(<MarkdownContent text={text} localLinks={false} />);
  expect(disabled).toContain("<code>/tmp/grilling/cli-session-import/round-1.html</code>");
  expect(disabled).not.toContain("data-local-path");
});

it("renders inline code paths, labeled inline code paths, bare paths, bare URLs, and emphasized links as clickable", () => {
  vi.stubGlobal("gomsoonDesktop", { localLinks: true });
  const briefing = "/Users/dev/Desktop/projects/hq/briefings/2026-12-28.html";
  const labeledCode = renderToStaticMarkup(<MarkdownContent text={`\`HTML: ${briefing}\``} />);
  expect(labeledCode).toContain('<code class="ws-inline-code gm-mono">');
  expect(labeledCode).toContain(`data-local-path="${briefing}">${briefing}</button>`);

  const pureCode = renderToStaticMarkup(<MarkdownContent text={`\`${briefing}\``} />);
  expect(pureCode).toContain(`data-local-path="${briefing}">${briefing}</button>`);

  const spacedCode = renderToStaticMarkup(<MarkdownContent text="`/Users/dev/My Docs/a.html`" />);
  expect(spacedCode).toContain('data-local-path="/Users/dev/My Docs/a.html">/Users/dev/My Docs/a.html</button>');

  const bareAndBold = renderToStaticMarkup(
    <MarkdownContent text={`**${briefing}** and **https://example.com/docs** and \`https://example.org\``} />,
  );
  expect(bareAndBold).toContain(`<strong><button type="button" class="ws-link ws-local-link" title="${briefing}" data-local-path="${briefing}">${briefing}</button></strong>`);
  expect(bareAndBold).toContain('<strong><a href="https://example.com/docs"');
  expect(bareAndBold).toContain('<a href="https://example.org/"');

  const relativeWithCwd = renderToStaticMarkup(
    <MarkdownContent text="Open `src/App.tsx:10` or `HTML: src/a.html` or [App](src/App.tsx)" cwd="/Users/dev/repo" />,
  );
  expect(relativeWithCwd).toContain('data-local-path="/Users/dev/repo/src/App.tsx:10">src/App.tsx:10</button>');
  expect(relativeWithCwd).toContain('data-local-path="/Users/dev/repo/src/a.html">src/a.html</button>');
  expect(relativeWithCwd).toContain('data-local-path="/Users/dev/repo/src/App.tsx">App</button>');

  // Inline code non-paths like localhost:3000 or 16:9 must stay plain code.
  const nonPaths = renderToStaticMarkup(
    <MarkdownContent text="`localhost:3000` and `16:9`" cwd="/Users/dev/repo" />,
  );
  expect(nonPaths).not.toContain("data-local-path");

  // Shared chats (localLinks=false) must never emit clickable local buttons even for bare or inline-code paths.
  const disabled = renderToStaticMarkup(
    <MarkdownContent text={`\`HTML: ${briefing}\` and ${briefing}`} localLinks={false} />,
  );
  expect(disabled).not.toContain("data-local-path");
  expect(disabled).not.toContain("<button");
});
