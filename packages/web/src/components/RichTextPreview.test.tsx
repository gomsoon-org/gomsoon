// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RichTextPreview } from "./RichTextPreview";
import { CSV_MAX_ROWS } from "../lib/csv";
import { PREVIEW_MAX_BYTES } from "../lib/file-preview";
import { FilePanes, FileTabs } from "./FilePanel";
import { fileKey } from "./ChatPanels";
import { MarkdownContent } from "./MarkdownContent";
import { FilePanelContext, ReplyFiles } from "./ReplyFiles";
import { usePageFind } from "../lib/page-find";

const mockFiles = vi.hoisted(() => new Map<string, { type: string; content: string; size?: number }>());

vi.mock("../api", async (load) => ({
  ...(await load<typeof import("../api")>()),
  replyVersion: () => "v1",
  getActiveRemoteHost: () => null,
  fetchReplyFile: async (_s: string, _m: string, path: string) => {
    const entry = mockFiles.get(path);
    if (!entry) throw new Error("not found");
    return {
      type: entry.type,
      size: entry.size ?? entry.content.length,
      text: async () => entry.content,
    };
  },
}));

let el: HTMLElement;
let root: ReturnType<typeof createRoot>;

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
  mockFiles.clear();
  vi.unstubAllGlobals();
});

describe("RichTextPreview", () => {
  it("renders sanitized GFM Markdown and switches between Rendered and Raw modes", async () => {
    const md = [
      "# Security Report",
      "",
      "- [x] Checked links",
      "- [ ] Pending audit",
      "",
      "Click [bad](javascript:alert(1)) or [ok](https://example.com).",
      "",
      '<script>window.__xss = true;</script><img src=x onerror="alert(1)">',
      "",
      "| Col A | Col B |",
      "| --- | ---: |",
      "| alpha | 42 |",
    ].join("\n");

    await act(async () => {
      root.render(<RichTextPreview text={md} byteSize={md.length} kind="markdown" name="report.md" />);
    });

    // Formatted Markdown elements rendered
    expect(el.querySelector("h2.ws-md-h1")?.textContent).toBe("Security Report");
    const checkboxes = el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]?.checked).toBe(true);
    expect(checkboxes[1]?.checked).toBe(false);
    expect(el.querySelector("table.ws-md-table")).toBeTruthy();

    // XSS payloads neutralized: no <script>, no <img>, no javascript: href
    expect(el.querySelector("script")).toBeNull();
    expect(el.querySelector("img")).toBeNull();
    const links = [...el.querySelectorAll("a")];
    expect(links.some((a) => (a.getAttribute("href") ?? "").toLowerCase().startsWith("javascript:"))).toBe(false);
    expect(links.some((a) => a.getAttribute("href") === "https://example.com/")).toBe(true);
    expect(el.textContent).toContain("<script>window.__xss = true;</script>");

    // Toggle to Raw
    const rawBtn = [...el.querySelectorAll("button")].find((b) => b.textContent === "Raw")!;
    const renderedBtn = [...el.querySelectorAll("button")].find((b) => b.textContent === "Rendered")!;
    expect(renderedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(rawBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => rawBtn.click());
    expect(rawBtn.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector("pre.file-preview-raw")?.textContent).toBe(md);
    expect(el.querySelector("h2.ws-md-h1")).toBeNull();

    // Toggle back to Rendered
    await act(async () => renderedBtn.click());
    expect(renderedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector("h2.ws-md-h1")?.textContent).toBe("Security Report");
  });

  it("renders CSV and TSV tables with quoted fields, numeric alignment, escaping, and raw toggle", async () => {
    const csv = 'item,qty,notes\n"Widget, Pro",42,"Line 1\nLine 2 ""ok"""\n"<script>x</script>",7,"safe"';

    await act(async () => {
      root.render(<RichTextPreview text={csv} byteSize={csv.length} kind="csv" name="items.csv" />);
    });

    const table = el.querySelector("table.file-preview-table")!;
    expect(table).toBeTruthy();
    expect(el.querySelector("script")).toBeNull();
    const headers = [...table.querySelectorAll("thead th")].map((th) => th.textContent);
    expect(headers).toEqual(["#", "item", "qty", "notes"]);

    const firstRow = table.querySelector("tbody tr:first-child")!;
    expect(firstRow.querySelector('th[scope="row"]')?.textContent).toBe("1");
    const firstRowCells = [...firstRow.querySelectorAll("td")];
    expect(firstRowCells.map((td) => td.textContent)).toEqual([
      "Widget, Pro",
      "42",
      'Line 1\nLine 2 "ok"',
    ]);
    // Numeric column right-aligned
    expect(firstRowCells[1]?.getAttribute("data-align")).toBe("right");
    expect(firstRowCells[0]?.getAttribute("data-align")).toBe("left");
    expect(el.querySelector(".file-preview-table-wrap")?.getAttribute("tabindex")).toBe("0");

    // Raw toggle works for CSV too
    const rawBtn = [...el.querySelectorAll("button")].find((b) => b.textContent === "Raw")!;
    await act(async () => rawBtn.click());
    expect(el.querySelector("pre.file-preview-raw")?.textContent).toBe(csv);
    expect(el.querySelector("table.file-preview-table")).toBeNull();
  });

  it("falls back to raw text with a clear banner for oversized files", async () => {
    const sample = "# Huge File\nBody";
    await act(async () => {
      root.render(
        <RichTextPreview
          text={sample}
          byteSize={PREVIEW_MAX_BYTES + 1024}
          kind="markdown"
          name="huge.md"
        />,
      );
    });

    const notice = el.querySelector('[role="status"].file-preview-notice');
    expect(notice).toBeTruthy();
    expect(notice?.textContent).toContain("512 KB");
    expect(el.querySelector("pre.file-preview-raw")?.textContent).toBe(sample);
    expect(el.querySelector("h2.ws-md-h1")).toBeNull();
    // Toggle is omitted when forced to raw fallback
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Rendered")).toBe(false);

    // Row-limit fallback banner for CSV under byte limit but over 5,000 rows
    const manyRows = ["a,b", ...Array.from({ length: CSV_MAX_ROWS + 5 }, (_, i) => `${i},x`)].join("\n");
    await act(async () => {
      root.render(
        <RichTextPreview text={manyRows} byteSize={manyRows.length} kind="csv" name="many.csv" />,
      );
    });
    const rowNotice = el.querySelector('[role="status"].file-preview-notice');
    expect(rowNotice?.textContent).toContain("5,000 rows");
    expect(el.querySelector("pre.file-preview-raw")).toBeTruthy();
    expect(el.querySelector("table.file-preview-table")).toBeNull();
  });

  it("opens .md and .csv chat links in the side panel on desktop and dialog on mobile", async () => {
    mockFiles.set("/tmp/guide.md", { type: "text/markdown", content: "# Hello Desktop\n\n- [x] Ready" });
    mockFiles.set("/tmp/metrics.csv", { type: "text/csv", content: "k,v\nlatency,12" });

    function DesktopFixture() {
      const [open, setOpen] = useState<{ messageId: string; path: string }[]>([]);
      const view = open.length ? fileKey(open.at(-1)!) : null;
      const find = usePageFind(view);
      return (
        <>
          <FilePanelContext.Provider value={(next) => setOpen([next])}>
            <ReplyFiles sessionId="s" messageId="m">
              <MarkdownContent text="[Guide](</tmp/guide.md>) [Metrics](</tmp/metrics.csv>)" />
            </ReplyFiles>
          </FilePanelContext.Provider>
          {view && (
            <FileTabs
              files={open}
              tools={[]}
              view={view}
              diffCount={0}
              find={find}
              onView={() => {}}
              onClose={() => setOpen([])}
              onClosePanel={() => setOpen([])}
            />
          )}
          {view && <FilePanes sessionId="s" files={open} view={view} find={find} onWebTab={() => {}} />}
        </>
      );
    }

    await act(async () => root.render(<DesktopFixture />));
    const links = el.querySelectorAll<HTMLButtonElement>(".reply-link");
    expect(links).toHaveLength(2);

    await act(async () => links[0]!.click());
    expect(el.querySelector(".reply-pane h2.ws-md-h1")?.textContent).toBe("Hello Desktop");

    await act(async () => links[1]!.click());
    expect(el.querySelector(".reply-pane table.file-preview-table")).toBeTruthy();

    // Mobile (FilePanelContext = null) opens inside full-screen dialog.reply-viewer
    await act(async () => {
      root.render(
        <FilePanelContext.Provider value={null}>
          <ReplyFiles sessionId="s" messageId="m">
            <MarkdownContent text="[Guide](</tmp/guide.md>)" />
          </ReplyFiles>
        </FilePanelContext.Provider>,
      );
    });
    await act(async () => el.querySelector<HTMLButtonElement>(".reply-link")!.click());
    const dialog = document.querySelector("dialog.reply-viewer");
    expect(dialog).toBeTruthy();
    expect(dialog?.querySelector("h2.ws-md-h1")?.textContent).toBe("Hello Desktop");
  });
});
