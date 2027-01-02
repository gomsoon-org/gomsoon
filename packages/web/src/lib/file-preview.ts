import { LOCAL_LINE_SUFFIX_RE } from "@gomsoon/protocol";

export type RichPreviewKind = "markdown" | "csv" | "tsv";

export const PREVIEW_MAX_BYTES = 512 * 1024;

const HTML_EXT_RE = /\.html?$/i;
const OFFICE_EXT_RE = /\.(docx|xlsx|pptx)$/i;
const PREVIEWABLE_FILE_RE = /\.(html?|md|markdown|csv|tsv|docx|xlsx|pptx)$/i;
const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
const CSV_EXT_RE = /\.csv$/i;
const TSV_EXT_RE = /\.tsv$/i;

function stripLineSuffix(path: string): string {
  return path.replace(LOCAL_LINE_SUFFIX_RE, "");
}

export function isHtmlFilePath(path: string): boolean {
  return HTML_EXT_RE.test(stripLineSuffix(path));
}

export function isOfficeFilePath(path: string): boolean {
  return OFFICE_EXT_RE.test(stripLineSuffix(path));
}

export function officeExtensionLabel(path: string): string | null {
  const match = OFFICE_EXT_RE.exec(stripLineSuffix(path));
  return match ? match[1]!.toUpperCase() : null;
}

export function isPreviewableFilePath(path: string): boolean {
  return PREVIEWABLE_FILE_RE.test(stripLineSuffix(path));
}

export function detectPreviewKind(path: string, mime?: string): RichPreviewKind | null {
  const cleanPath = stripLineSuffix(path);
  if (MARKDOWN_EXT_RE.test(cleanPath)) return "markdown";
  if (CSV_EXT_RE.test(cleanPath)) return "csv";
  if (TSV_EXT_RE.test(cleanPath)) return "tsv";

  const baseMime = mime?.split(";")[0]?.trim().toLowerCase();
  if (baseMime === "text/markdown" || baseMime === "text/x-markdown") return "markdown";
  if (baseMime === "text/csv") return "csv";
  if (baseMime === "text/tab-separated-values") return "tsv";
  return null;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}
