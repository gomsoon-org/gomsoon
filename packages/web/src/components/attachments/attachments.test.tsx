import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ComposerItem } from "../../attachments/drafts";
import { ComposerAttachments } from "./ComposerAttachments";
import { SentAttachments } from "./SentAttachments";
import { formatSize, readyToSend, summaryText } from "./summary";

const item = (n: number, patch: Partial<ComposerItem> = {}): ComposerItem => ({
  id: `upload-${n}`,
  name: n > 8 ? `file-${n}.pdf` : `IMG_${n}.jpg`,
  mimeType: n > 8 ? "application/pdf" : "image/jpeg",
  size: 1_258_291,
  status: "done",
  progress: 1,
  ...patch,
});
const ten = Array.from({ length: 10 }, (_, i) => item(i + 1));

const composer = (items: ComposerItem[], open: boolean) =>
  renderToStaticMarkup(
    <ComposerAttachments
      items={items}
      open={open}
      onOpenChange={() => undefined}
      onRemove={() => undefined}
      onRetry={() => undefined}
    />,
  );
const rowNames = (html: string) => [...html.matchAll(/class="att-name gm-mono">([^<]+)</g)].map((m) => m[1]);

describe("attachment summary", () => {
  it("counts photos and files", () => {
    expect(summaryText(ten)).toBe("10 attachments · 8 photos, 2 files");
    expect(summaryText([item(1)])).toBe("1 attachment · 1 photo");
    expect(summaryText([item(9)])).toBe("1 attachment · 1 file");
  });

  it("reports uploads in progress and failures", () => {
    const uploading = [item(1), item(2, { status: "uploading", progress: 0 }), item(3, { status: "waiting", progress: 0 })];
    expect(summaryText(uploading)).toBe("Uploading 33% · 1 of 3 done");
    const halfway = [item(1, { status: "uploading", progress: 0.26 })];
    expect(summaryText(halfway)).toBe("Uploading 26% · 0 of 1 done");
    expect(summaryText([item(1), item(2, { status: "failed" })])).toBe("1 of 2 failed");
    const mixed = [item(1, { status: "failed" }), item(2, { status: "uploading" }), item(3)];
    expect(summaryText(mixed)).toBe("1 of 3 failed · 1 of 3 done");
    const huge = item(2, { status: "failed", size: 60 * 1024 * 1024 });
    expect(summaryText([item(1), huge])).toBe("1 file too large");
  });

  it("allows sending text or finished attachments only", () => {
    expect(readyToSend("", [])).toBe(false);
    expect(readyToSend("hi", [])).toBe(true);
    expect(readyToSend("  ", [item(1)])).toBe(true);
    expect(readyToSend("hi", [item(1, { status: "uploading" })])).toBe(false);
    expect(readyToSend("hi", [item(1, { status: "failed" })])).toBe(false);
  });

  it("shows sizes in a short form", () => {
    expect(formatSize(1_258_291)).toBe("1.2 MB");
    expect(formatSize(348_160)).toBe("340 KB");
    expect(formatSize(12)).toBe("12 B");
  });
});

describe("composer attachments", () => {
  it("shows nothing without attachments", () => {
    expect(composer([], false)).toBe("");
  });

  it("shows one summary row while closed", () => {
    const html = composer(ten, false);
    expect(html).toContain("10 attachments · 8 photos, 2 files");
    expect(rowNames(html)).toEqual([]);
  });

  it("opens into the file list with a remove button on each row", () => {
    const html = composer(ten, true);
    expect(rowNames(html)).toEqual(["IMG_1.jpg", "IMG_2.jpg", "IMG_3.jpg", "IMG_4.jpg"]);
    expect(html.match(/aria-label="Remove /g)).toHaveLength(4);
    expect(html).toContain("Show 6 more");
    expect(html).toContain("Collapse");
  });

  it("offers a retry on a failed row, also when it is past the first four", () => {
    const items = ten.map((it, i) => (i === 6 ? { ...it, status: "failed" as const } : it));
    const html = composer(items, true);
    expect(rowNames(html)).toContain("IMG_7.jpg");
    expect(html).toContain("Retry");
  });
});

describe("sent attachments", () => {
  it("lists four files and offers the rest", () => {
    const html = renderToStaticMarkup(
      <SentAttachments
        sessionId="s1"
        attachments={ten.map(({ id, name, mimeType, size }) => ({ id, name, mimeType, size }))}
      />,
    );
    expect(rowNames(html)).toEqual(["IMG_1.jpg", "IMG_2.jpg", "IMG_3.jpg", "IMG_4.jpg"]);
    expect(html).toContain("Show 6 more");
    expect(html).not.toContain('aria-label="Remove ');
  });
});
