import { describe, expect, it } from "vitest";
import {
  CSV_MAX_CELLS,
  CSV_MAX_COLUMNS,
  CSV_MAX_ROWS,
  parseDelimitedTable,
} from "./csv";
import {
  PREVIEW_MAX_BYTES,
  detectPreviewKind,
  formatByteSize,
  isHtmlFilePath,
  isPreviewableFilePath,
} from "./file-preview";

describe("preview file detection", () => {
  it("detects markdown, csv, and tsv by extension or mime type", () => {
    expect(detectPreviewKind("/Users/dev/notes.md")).toBe("markdown");
    expect(detectPreviewKind("/Users/dev/README.MARKDOWN")).toBe("markdown");
    expect(detectPreviewKind("/Users/dev/notes.md:12")).toBe("markdown");
    expect(detectPreviewKind("/Users/dev/notes.md#L10-L20")).toBe("markdown");
    expect(detectPreviewKind("/Users/dev/data.csv")).toBe("csv");
    expect(detectPreviewKind("/Users/dev/data.tsv")).toBe("tsv");
    expect(detectPreviewKind("/Users/dev/raw.txt", "text/markdown")).toBe("markdown");
    expect(detectPreviewKind("/Users/dev/raw.txt", "text/csv; charset=utf-8")).toBe("csv");
    expect(detectPreviewKind("/Users/dev/raw.txt", "text/tab-separated-values")).toBe("tsv");
    expect(detectPreviewKind("/Users/dev/main.ts", "text/plain")).toBeNull();
  });

  it("identifies html and previewable paths consistently with line suffixes", () => {
    expect(isHtmlFilePath("/Users/dev/report.html:5")).toBe(true);
    expect(isHtmlFilePath("/Users/dev/report.htm#L2")).toBe(true);
    expect(isHtmlFilePath("/Users/dev/report.md")).toBe(false);
    expect(isPreviewableFilePath("/Users/dev/report.html")).toBe(true);
    expect(isPreviewableFilePath("/Users/dev/report.htm")).toBe(true);
    expect(isPreviewableFilePath("/Users/dev/report.md")).toBe(true);
    expect(isPreviewableFilePath("/Users/dev/report.markdown")).toBe(true);
    expect(isPreviewableFilePath("/Users/dev/data.csv")).toBe(true);
    expect(isPreviewableFilePath("/Users/dev/data.tsv")).toBe(true);
    expect(isPreviewableFilePath("/Users/dev/data.csv:5")).toBe(true);
    expect(isPreviewableFilePath("/Users/dev/app.ts")).toBe(false);
  });

  it("formats byte sizes cleanly", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatByteSize(512 * 1024)).toBe("512 KB");
    expect(formatByteSize(1_500_000)).toBe("1.4 MB");
    expect(PREVIEW_MAX_BYTES).toBe(512 * 1024);
  });
});

describe("parseDelimitedTable", () => {
  it("parses embedded commas, escaped quotes, and embedded newlines per RFC 4180", () => {
    const csv = [
      "name,count,notes",
      '"Alpha, Inc.",1200,"Said ""hello"" to team"',
      '"Beta",45,"Line one\nLine two"',
      '"Gamma",-3.5%,"Trailing comma,"',
    ].join("\r\n");

    const result = parseDelimitedTable(csv, ",");
    expect(result.exceedsLimit).toBeNull();
    expect(result.headers).toEqual(["name", "count", "notes"]);
    expect(result.rows).toEqual([
      ["Alpha, Inc.", "1200", 'Said "hello" to team'],
      ["Beta", "45", "Line one\nLine two"],
      ["Gamma", "-3.5%", "Trailing comma,"],
    ]);
    expect(result.alignments).toEqual(["left", "right", "left"]);
  });

  it("parses TSV with tab delimiters and strips UTF-8 BOM", () => {
    const tsv = "\uFEFFcol_a\tcol_b\tamount\nfoo,bar\tbaz\t$1,234.50\nqux\tquux\t$99.00\n";
    const result = parseDelimitedTable(tsv, "\t");
    expect(result.headers).toEqual(["col_a", "col_b", "amount"]);
    expect(result.rows).toEqual([
      ["foo,bar", "baz", "$1,234.50"],
      ["qux", "quux", "$99.00"],
    ]);
    expect(result.alignments).toEqual(["left", "left", "right"]);
  });

  it("normalizes ragged rows to uniform column counts", () => {
    const csv = "a,b\n1,2,3\n4\n";
    const result = parseDelimitedTable(csv, ",");
    expect(result.headers).toEqual(["a", "b", "Column 3"]);
    expect(result.rows).toEqual([
      ["1", "2", "3"],
      ["4", "", ""],
    ]);
  });

  it("caps rows, columns, and total cells before padding to prevent memory exhaustion", () => {
    const manyRows = ["a,b", ...Array.from({ length: 12 }, (_, i) => `${i},val`)].join("\n");
    expect(parseDelimitedTable(manyRows, ",", { maxRows: 10 }).exceedsLimit).toBe("rows");

    // Adversarial 12 KB CSV: 2,000-column header + 4,999 one-cell rows would otherwise pad to ~10M cells
    const wideHeader = Array.from({ length: 2_000 }, (_, i) => `c${i}`).join(",");
    const sparseRows = Array.from({ length: 100 }, () => "x").join("\n");
    const wideRes = parseDelimitedTable(`${wideHeader}\n${sparseRows}`, ",");
    expect(wideRes.exceedsLimit).toBe("columns");
    expect(wideRes.rows).toEqual([]);

    // Moderate columns (50) x 2,500 rows = 125,000 cells > CSV_MAX_CELLS (100,000)
    const row50 = Array.from({ length: 50 }, (_, i) => String(i)).join(",");
    const denseCsv = [row50, ...Array.from({ length: 2_500 }, () => row50)].join("\n");
    const denseRes = parseDelimitedTable(denseCsv, ",");
    expect(denseRes.exceedsLimit).toBe("cells");
    expect(denseRes.rows).toEqual([]);

    expect(CSV_MAX_ROWS).toBe(5_000);
    expect(CSV_MAX_COLUMNS).toBe(500);
    expect(CSV_MAX_CELLS).toBe(100_000);
  });

  it("handles empty input gracefully", () => {
    expect(parseDelimitedTable("", ",")).toMatchObject({
      headers: [],
      rows: [],
      exceedsLimit: null,
    });
  });
});
