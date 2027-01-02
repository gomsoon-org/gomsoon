import { XMLParser } from "fast-xml-parser";
import { unzipSync, zipSync } from "fflate";
import mammoth from "mammoth";
import { OfficePreviewError, type OfficeExtension } from "./errors.js";

export const OFFICE_CONVERTER_VERSION = "v5";
const MAX_ZIP_ENTRIES = 2_000;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_EMBEDDED_IMAGE_TOTAL_BYTES = 9 * 1024 * 1024;
const MAX_SHEETS = 50;
const MAX_SHEET_ROWS = 5_000;
const MAX_SHEET_COLS = 100;
const MAX_TOTAL_CELLS = 100_000;
const MAX_SLIDES = 200;

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const DISALLOWED_XML_RE = /<!(?:DOCTYPE|ENTITY)\b/i;
const SAFE_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
});

const orderedXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  preserveOrder: true,
});

const xlsxXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  removeNSPrefix: true,
});

function decodeNumericEntities(text: string): string {
  return text.replace(/&#(x?[0-9a-fA-F]+);/g, (full, raw: string) => {
    const code = raw.startsWith("x") || raw.startsWith("X") ? Number.parseInt(raw.slice(1), 16) : Number.parseInt(raw, 10);
    if (!Number.isFinite(code) || code < 0x20 || code > 0x10ffff) return full;
    try {
      return String.fromCodePoint(code);
    } catch {
      return full;
    }
  });
}

function escapeHtml(text: string): string {
  return decodeNumericEntities(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

const SKIPPED_MEDIA_EXT_RE = /\.(mp4|m4v|mov|avi|wmv|mkv|webm|mp3|wav|m4a|ogg|flac|bin)$/i;

function safeUnzip(buffer: Buffer): Record<string, Uint8Array> {
  if (buffer.length >= OLE2_MAGIC.length && buffer.subarray(0, OLE2_MAGIC.length).equals(OLE2_MAGIC)) {
    throw new OfficePreviewError(
      "office_file_encrypted",
      "This Office document is password-protected or uses an older binary format that cannot be previewed.",
    );
  }
  if (buffer.length < ZIP_MAGIC.length || !buffer.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC)) {
    throw new OfficePreviewError(
      "office_conversion_failed",
      "This file is not a valid Office Open XML document.",
    );
  }

  let entryCount = 0;
  let totalSize = 0;
  const declaredSizes = new Map<string, number>();
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength), {
      filter(file) {
        entryCount += 1;
        if (entryCount > MAX_ZIP_ENTRIES) {
          throw new OfficePreviewError("office_conversion_failed", "Office archive contains too many entries.");
        }
        if (file.name.startsWith("/") || file.name.includes("..")) {
          throw new OfficePreviewError("office_conversion_failed", "Office archive contains an invalid path.");
        }
        if (SKIPPED_MEDIA_EXT_RE.test(file.name)) {
          return false;
        }
        const effectiveSize = Math.max(file.size, file.originalSize);
        if (effectiveSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
          throw new OfficePreviewError("office_conversion_failed", "Office archive entry exceeds size limit.");
        }
        totalSize += effectiveSize;
        if (totalSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
          throw new OfficePreviewError("office_conversion_failed", "Office archive uncompressed size exceeds limit.");
        }
        declaredSizes.set(file.name, file.originalSize);
        return true;
      },
    });
  } catch (err) {
    if (err instanceof OfficePreviewError) throw err;
    throw new OfficePreviewError("office_conversion_failed", "Unable to read this Office archive.");
  }

  // Re-verify actual inflated sizes (zip headers can lie) and reject XXE declarations.
  let actualTotal = 0;
  for (const [name, data] of Object.entries(entries)) {
    const declared = declaredSizes.get(name);
    if (declared !== undefined && declared !== data.byteLength) {
      throw new OfficePreviewError("office_conversion_failed", "Office archive entry size mismatch.");
    }
    actualTotal += data.byteLength;
    if (data.byteLength > MAX_ENTRY_UNCOMPRESSED_BYTES || actualTotal > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new OfficePreviewError("office_conversion_failed", "Office archive uncompressed size exceeds limit.");
    }
    if (/\.(xml|rels)$/i.test(name)) {
      const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
      if (DISALLOWED_XML_RE.test(text)) {
        throw new OfficePreviewError(
          "office_conversion_failed",
          "Office document contains disallowed XML entity declarations.",
        );
      }
    }
  }
  return entries;
}

function readXmlEntry(entries: Record<string, Uint8Array>, path: string): Record<string, unknown> | null {
  const normalized = path.replace(/^\/+/, "");
  const raw = entries[normalized];
  if (!raw) return null;
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
  if (DISALLOWED_XML_RE.test(text)) {
    throw new OfficePreviewError("office_conversion_failed", "Office document contains disallowed XML entity declarations.");
  }
  return xmlParser.parse(text) as Record<string, unknown>;
}

function readXlsxXmlEntry(entries: Record<string, Uint8Array>, path: string): Record<string, unknown> | null {
  const normalized = path.replace(/^\/+/, "");
  const raw = entries[normalized];
  if (!raw) return null;
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
  if (DISALLOWED_XML_RE.test(text)) {
    throw new OfficePreviewError("office_conversion_failed", "Office document contains disallowed XML entity declarations.");
  }
  return xlsxXmlParser.parse(text) as Record<string, unknown>;
}

function resolveRelTarget(baseDir: string, target: string): string {
  const clean = target.replace(/^\/+/, "");
  if (target.startsWith("/")) return clean;
  const parts = (baseDir ? baseDir.split("/") : []).concat(clean.split("/"));
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return resolved.join("/");
}

function parseRelationships(entries: Record<string, Uint8Array>, relsPath: string): Map<string, { type: string; target: string }> {
  const map = new Map<string, { type: string; target: string }>();
  const doc = readXmlEntry(entries, relsPath);
  const rels = asArray((doc?.["Relationships"] as Record<string, unknown> | undefined)?.["Relationship"]);
  for (const rel of rels) {
    const r = rel as Record<string, string>;
    if (r["@_Id"] && r["@_Target"]) {
      map.set(r["@_Id"], { type: r["@_Type"] ?? "", target: r["@_Target"] });
    }
  }
  return map;
}

const ALLOWED_TAGS = new Set([
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "b", "em", "i", "u", "s", "del", "sub", "sup",
  "ul", "ol", "li", "blockquote", "pre", "code",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "a", "img", "span", "div",
]);

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function sanitizeHref(raw: string): string | null {
  const trimmed = decodeBasicEntities(raw).trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("#")) return trimmed;
  return null;
}

function sanitizeImageSrc(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,[A-Za-z0-9+/=]+$/i.exec(trimmed);
  return match ? trimmed : null;
}

/** Allowlist sanitizer for mammoth-generated HTML fragments. */
function sanitizeMammothHtml(html: string): string {
  // Strip dangerous block tags with their inner contents first.
  const stripped = html
    .replace(/<(script|style|iframe|object|embed|svg|math)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|style|iframe|object|embed|svg|math)[^>]*\/?>/gi, "");

  return stripped.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (full, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return "";
    if (full.startsWith("</")) return `</${tag}>`;

    const attrs: string[] = [];
    const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let match: RegExpExecArray | null;
    while ((match = attrRe.exec(rawAttrs)) !== null) {
      const name = match[1]!.toLowerCase();
      const value = match[2] ?? match[3] ?? match[4] ?? "";
      if (name.startsWith("on")) continue;
      if (tag === "a" && name === "href") {
        const safe = sanitizeHref(value);
        if (safe) attrs.push(`href="${escapeHtml(safe)}" rel="noopener noreferrer"`);
      } else if (tag === "img" && name === "src") {
        const safe = sanitizeImageSrc(value);
        if (safe) attrs.push(`src="${safe}"`);
      } else if (tag === "img" && name === "alt") {
        attrs.push(`alt="${escapeHtml(decodeBasicEntities(value))}"`);
      } else if ((tag === "td" || tag === "th") && (name === "colspan" || name === "rowspan")) {
        const n = Number.parseInt(value, 10);
        if (Number.isFinite(n) && n > 1 && n <= 100) attrs.push(`${name}="${n}"`);
      }
    }
    const selfClose = tag === "br" || tag === "hr" || tag === "img" ? " /" : "";
    return `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}${selfClose}>`;
  });
}

const SHARED_CSS = `
  :root {
    --gm-bg: #171717; --gm-surface: #1b1b1d; --gm-elevated: #262629;
    --gm-border: #2e2e32; --gm-border-strong: #3f3f46;
    --gm-ink: #f3f4f6; --gm-muted: #9ca3af; --gm-accent: #10a37f;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; min-height: 100%;
    background: var(--gm-bg); color: var(--gm-ink);
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    font-size: 14px; line-height: 1.55; -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: "SF Mono", ui-monospace, Menlo, Consolas, monospace; }
  .office-shell { display: flex; flex-direction: column; min-height: 100vh; }
  .office-bar {
    position: sticky; top: 0; z-index: 20;
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 9px 14px; background: var(--gm-surface); border-bottom: 1px solid var(--gm-border);
    font-size: 12.5px;
  }
  .office-bar-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .office-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .office-meta { color: var(--gm-muted); font-size: 12px; flex: none; }
  .office-tag {
    padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 700;
    letter-spacing: 0.03em; flex: none;
  }
  .tag-docx { background: rgba(59, 130, 246, 0.2); color: #93c5fd; }
  .tag-xlsx { background: rgba(16, 185, 129, 0.2); color: #6ee7b7; }
  .tag-pptx { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
  .office-notice {
    margin: 12px 14px 0; padding: 10px 12px; border-radius: 8px;
    background: rgba(224, 159, 62, 0.14); border: 1px solid rgba(224, 159, 62, 0.35);
    color: #f6c978; font-size: 12.5px;
  }
  .office-canvas { flex: 1; padding: 16px; display: flex; flex-direction: column; align-items: center; gap: 16px; }
  .paper-sheet {
    width: 100%; max-width: 820px; background: #ffffff; color: #18181b;
    border-radius: 8px; box-shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
    padding: 28px 32px; overflow-wrap: anywhere;
  }
  .paper-sheet h1 { margin: 0 0 12px; font-size: 22px; color: #111827; border-bottom: 1px solid #e5e7eb; padding-bottom: 8px; }
  .paper-sheet h2 { margin: 20px 0 8px; font-size: 17px; color: #111827; }
  .paper-sheet h3 { margin: 16px 0 6px; font-size: 15px; color: #1f2937; }
  .paper-sheet p { margin: 0 0 10px; color: #27272a; }
  .paper-sheet ul, .paper-sheet ol { margin: 0 0 12px; padding-left: 22px; color: #27272a; }
  .paper-sheet li { margin-bottom: 4px; }
  .paper-sheet blockquote { margin: 12px 0; padding: 8px 14px; border-left: 3px solid #d1d5db; color: #4b5563; background: #f9fafb; }
  .paper-sheet img { max-width: 100%; height: auto; border-radius: 4px; margin: 8px 0; }
  .paper-sheet table { width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 13px; display: block; overflow-x: auto; }
  .paper-sheet th, .paper-sheet td { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; vertical-align: top; }
  .paper-sheet th { background: #f3f4f6; font-weight: 600; color: #111827; }
  .paper-sheet a { color: #1d4ed8; text-decoration: underline; }
  .paper-empty { color: #6b7280; font-style: italic; }
  @media (max-width: 600px) {
    .office-canvas { padding: 10px; }
    .paper-sheet { padding: 18px 16px; border-radius: 6px; }
  }
`;

function wrapDocument(title: string, extraCss: string, bodyHtml: string, script = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${SHARED_CSS}${extraCss}</style>
</head>
<body>${bodyHtml}${script ? `<script>${script}</script>` : ""}</body>
</html>`;
}

async function convertDocx(entries: Record<string, Uint8Array>, fileName: string, origByteSize: number): Promise<string> {
  // Resolve main document part through _rels/.rels (fallback to word/document.xml).
  const rootRels = parseRelationships(entries, "_rels/.rels");
  let mainDocPath = "word/document.xml";
  for (const rel of rootRels.values()) {
    if (rel.type.endsWith("/officeDocument")) {
      mainDocPath = resolveRelTarget("", rel.target);
      break;
    }
  }
  const patchedEntries: Record<string, Uint8Array> = { ...entries };
  let docXml = "";
  const docXmlBytes = entries[mainDocPath];
  if (docXmlBytes) {
    docXml = Buffer.from(docXmlBytes.buffer, docXmlBytes.byteOffset, docXmlBytes.byteLength).toString("utf8");
    // Unwrap <w:fldSimple ...>...</w:fldSimple> (ignoring self-closing tags) so mammoth preserves simple field display text.
    if (/<w:fldSimple\b/.test(docXml)) {
      const unwrapped = docXml
        .replace(/<w:fldSimple\b[^>]*\/>/g, "")
        .replace(/<w:fldSimple\b[^>]*>([\s\S]*?)<\/w:fldSimple>/g, "$1");
      patchedEntries[mainDocPath] = new TextEncoder().encode(unwrapped);
    }
  }

  // Rebuild a stored (level 0) archive from already-verified entries so mammoth never re-inflates untrusted streams.
  const verifiedZip = Buffer.from(zipSync(patchedEntries, { level: 0 }));
  let embeddedBytes = 0;
  let skippedImages = 0;
  const result = await mammoth.convertToHtml(
    { buffer: verifiedZip },
    {
      convertImage: mammoth.images.imgElement(async image => {
        const contentType = image.contentType.toLowerCase();
        if (!SAFE_IMAGE_MIME.has(contentType)) {
          skippedImages += 1;
          return { src: "" };
        }
        const b64 = await image.read("base64");
        const approxBytes = Math.ceil((b64.length * 3) / 4);
        if (embeddedBytes + approxBytes > MAX_EMBEDDED_IMAGE_TOTAL_BYTES) {
          skippedImages += 1;
          return { src: "" };
        }
        embeddedBytes += approxBytes;
        return { src: `data:${contentType};base64,${b64}` };
      }),
    },
  );
  const cleanHtml = sanitizeMammothHtml(result.value).trim();
  const docxNotices: string[] = [];
  if (skippedImages > 0) {
    docxNotices.push(
      `${skippedImages} embedded image${skippedImages === 1 ? "" : "s"} skipped (unsupported format or size limit).`,
    );
  }
  const omittedParts: string[] = [];
  if (docXml) {
    if (/<w:(?:del|ins)\b/.test(docXml)) omittedParts.push("tracked changes");
    if (/<m:oMath(?:Para)?\b/.test(docXml)) omittedParts.push("equations");
    const altBlocks = docXml.match(/<mc:AlternateContent\b[\s\S]*?<\/mc:AlternateContent>/g) ?? [];
    if (altBlocks.some(block => /<mc:Choice\b/.test(block) && !/<mc:Fallback\b/.test(block))) {
      omittedParts.push("alternate drawing content");
    }
  }
  const entryNames = Object.keys(entries);
  if (entryNames.some(n => /^word\/(?:header|footer)\d*\.xml$/i.test(n))) omittedParts.push("headers/footers");
  if (entryNames.some(n => /^word\/comments\.xml$/i.test(n))) omittedParts.push("comments");
  if (entryNames.some(n => /^word\/charts\//i.test(n))) omittedParts.push("charts");
  if (entryNames.some(n => /^word\/diagrams\//i.test(n))) omittedParts.push("SmartArt diagrams");
  if (omittedParts.length > 0) {
    docxNotices.push(`Not shown in preview: ${omittedParts.join(", ")}.`);
  }
  const stylesBytes = entries["word/styles.xml"];
  const stylesXml = stylesBytes
    ? Buffer.from(stylesBytes.buffer, stylesBytes.byteOffset, stylesBytes.byteLength).toString("utf8")
    : "";
  const hasStyleNumbering = Boolean(
    docXml && stylesXml && /<w:pStyle\b/.test(docXml) && /<w:numPr\b/.test(stylesXml),
  );
  if ((docXml && /<w:numPr\b/.test(docXml)) || hasStyleNumbering) {
    docxNotices.push("List numbering in preview may differ from the original document.");
  }
  if (result.messages.some(m => m.type === "warning")) {
    docxNotices.push("Some document elements were simplified or omitted during conversion.");
  }
  const notice = docxNotices.length
    ? `<div class="office-notice" role="status">${docxNotices.map(escapeHtml).join(" ")}</div>`
    : "";
  const body = `<div class="office-shell">
  <header class="office-bar">
    <div class="office-bar-left"><span class="office-tag tag-docx">DOCX</span><span class="office-name">${escapeHtml(fileName)}</span></div>
    <span class="office-meta">${formatBytes(origByteSize)}</span>
  </header>
  ${notice}
  <main class="office-canvas">
    <article class="paper-sheet">${cleanHtml || '<p class="paper-empty">This document has no readable text content.</p>'}</article>
  </main>
</div>`;
  return wrapDocument(fileName, "", body);
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function indexToColLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref);
  if (!m) return null;
  return { col: colLettersToIndex(m[1]!.toUpperCase()), row: Number.parseInt(m[2]!, 10) - 1 };
}

function extractRichText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  const obj = node as Record<string, unknown>;
  if (obj["r"] !== undefined) {
    return asArray(obj["r"]).map(run => extractRichText((run as Record<string, unknown>)["t"])).join("");
  }
  if (obj["t"] !== undefined) return extractRichText(obj["t"]);
  if (obj["#text"] !== undefined) return String(obj["#text"]);
  return "";
}

function isElapsedTimeNumFmt(numFmtId: number, customFormats: Map<number, string>): boolean {
  if (numFmtId === 46) return true;
  const code = customFormats.get(numFmtId);
  if (!code) return false;
  const withoutQuoted = code.replace(/"[^"]*"/g, "");
  return /\[(?:h+|m+|s+)\]/i.test(withoutQuoted);
}

function formatIncludesSeconds(numFmtId: number, customFormats: Map<number, string>): boolean {
  if (numFmtId === 19 || numFmtId === 21 || numFmtId === 45 || numFmtId === 46 || numFmtId === 47) return true;
  const code = customFormats.get(numFmtId);
  if (!code) return false;
  return /s/i.test(code.replace(/"[^"]*"/g, ""));
}

function formatExcelDuration(serial: number, showSeconds: boolean): string {
  if (!Number.isFinite(serial)) return String(serial);
  const sign = serial < 0 ? "-" : "";
  const totalSeconds = Math.round(Math.abs(serial) * 86400);
  const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const mi = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const ss = totalSeconds % 60;
  return showSeconds || ss > 0 ? `${sign}${hh}:${mi}:${String(ss).padStart(2, "0")}` : `${sign}${hh}:${mi}`;
}

function isDateNumFmt(numFmtId: number, customFormats: Map<number, string>): boolean {
  if ((numFmtId >= 14 && numFmtId <= 22) || numFmtId === 45 || numFmtId === 47) return true;
  const code = customFormats.get(numFmtId);
  if (!code) return false;
  const cleaned = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
  return /[ymdhs]/i.test(cleaned) && !/[#0?]/.test(cleaned);
}

function formatExcelDate(serial: number, is1904: boolean, showSeconds = false): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return String(serial);
  // Pure time-of-day serial (0 <= serial < 1), e.g. 09:30.
  if (serial < 1) {
    const totalSeconds = Math.round(serial * 86400);
    const hh = String(Math.floor(totalSeconds / 3600) % 24).padStart(2, "0");
    const mi = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
    const ss = totalSeconds % 60;
    return showSeconds || ss > 0 ? `${hh}:${mi}:${String(ss).padStart(2, "0")}` : `${hh}:${mi}`;
  }
  const epochOffset = is1904 ? 24107 : 25569;
  const ms = Math.round((serial - epochOffset) * 86400 * 1000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hasTime = Math.abs(serial - Math.floor(serial)) > 1e-6;
  if (!hasTime) return `${yyyy}-${mm}-${dd}`;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = d.getUTCSeconds();
  return showSeconds || ss > 0
    ? `${yyyy}-${mm}-${dd} ${hh}:${mi}:${String(ss).padStart(2, "0")}`
    : `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function convertXlsx(entries: Record<string, Uint8Array>, fileName: string, byteSize: number): string {
  const wbDoc = readXlsxXmlEntry(entries, "xl/workbook.xml");
  if (!wbDoc) {
    throw new OfficePreviewError("office_conversion_failed", "Workbook metadata is missing from this .xlsx file.");
  }
  const rels = parseRelationships(entries, "xl/_rels/workbook.xml.rels");

  // Shared strings
  const sharedStrings: string[] = [];
  const ssDoc = readXlsxXmlEntry(entries, "xl/sharedStrings.xml");
  const sis = asArray((ssDoc?.["sst"] as Record<string, unknown> | undefined)?.["si"]);
  for (const si of sis) sharedStrings.push(extractRichText(si));

  // Styles for date / duration / percent detection
  const customFmts = new Map<number, string>();
  const styleNumFmtIds: number[] = [];
  const stylesDoc = readXlsxXmlEntry(entries, "xl/styles.xml");
  const styleSheet = stylesDoc?.["styleSheet"] as Record<string, unknown> | undefined;
  const numFmts = asArray((styleSheet?.["numFmts"] as Record<string, unknown> | undefined)?.["numFmt"]);
  for (const nf of numFmts) {
    const obj = nf as Record<string, string>;
    const id = Number.parseInt(obj["@_numFmtId"] ?? "", 10);
    if (Number.isFinite(id) && obj["@_formatCode"]) customFmts.set(id, obj["@_formatCode"]);
  }
  const cellXfs = asArray((styleSheet?.["cellXfs"] as Record<string, unknown> | undefined)?.["xf"]);
  for (const xf of cellXfs) {
    const obj = xf as Record<string, string>;
    styleNumFmtIds.push(Number.parseInt(obj["@_numFmtId"] ?? "0", 10) || 0);
  }

  const workbookRoot = wbDoc["workbook"] as Record<string, unknown> | undefined;
  const wbPr = workbookRoot?.["workbookPr"] as Record<string, string> | undefined;
  const is1904 = wbPr?.["@_date1904"] === "1" || wbPr?.["@_date1904"] === "true";
  const calcPr = workbookRoot?.["calcPr"] as Record<string, string> | undefined;
  const fullCalcOnLoad = calcPr?.["@_fullCalcOnLoad"] === "1" || calcPr?.["@_fullCalcOnLoad"] === "true";
  const sheetsContainer = workbookRoot?.["sheets"] as Record<string, unknown> | undefined;
  const sheetNodes = asArray(sheetsContainer?.["sheet"]);
  if (sheetNodes.length === 0) {
    throw new OfficePreviewError("office_conversion_failed", "No worksheets found in this .xlsx file.");
  }

  let totalCellsRendered = 0;
  let truncated = false;
  let hasUncachedFormulas = false;
  let hasAnyFormula = false;
  let hasDroppedNumberFormats = false;
  const sheetsHtml: { name: string; tableHtml: string; rows: number; cols: number }[] = [];

  for (const node of sheetNodes.slice(0, MAX_SHEETS)) {
    const sheetInfo = node as Record<string, string>;
    const name = sheetInfo["@_name"] || "Sheet";
    const rid = sheetInfo["@_id"];
    const rel = rid ? rels.get(rid) : undefined;
    if (!rel) continue;
    const sheetPath = resolveRelTarget("xl", rel.target);
    const sheetDoc = readXlsxXmlEntry(entries, sheetPath);
    const ws = sheetDoc?.["worksheet"] as Record<string, unknown> | undefined;
    if (!ws) continue;

    // Parse merged cells
    const merges = new Map<string, { colspan: number; rowspan: number }>();
    const covered = new Set<string>();
    const mergeNodes = asArray((ws["mergeCells"] as Record<string, unknown> | undefined)?.["mergeCell"]);
    for (const m of mergeNodes) {
      const ref = (m as Record<string, string>)["@_ref"];
      if (!ref || !ref.includes(":")) continue;
      const [startRef, endRef] = ref.split(":");
      const start = parseCellRef(startRef!);
      const end = parseCellRef(endRef!);
      if (!start || !end) continue;
      if (start.row >= MAX_SHEET_ROWS || start.col >= MAX_SHEET_COLS) continue;
      const clampedEndRow = Math.min(end.row, MAX_SHEET_ROWS - 1);
      const clampedEndCol = Math.min(end.col, MAX_SHEET_COLS - 1);
      if (clampedEndRow < start.row || clampedEndCol < start.col) continue;
      const colspan = Math.max(1, clampedEndCol - start.col + 1);
      const rowspan = Math.max(1, clampedEndRow - start.row + 1);
      merges.set(`${start.row}:${start.col}`, { colspan, rowspan });
      for (let r = start.row; r <= clampedEndRow; r += 1) {
        for (let c = start.col; c <= clampedEndCol; c += 1) {
          if (r !== start.row || c !== start.col) covered.add(`${r}:${c}`);
        }
      }
    }

    const rowNodes = asArray((ws["sheetData"] as Record<string, unknown> | undefined)?.["row"]);
    const cellMap = new Map<string, { text: string; numeric: boolean }>();
    let maxRow = -1;
    let maxCol = -1;

    for (const rNode of rowNodes) {
      const rObj = rNode as Record<string, unknown>;
      const rowNum = Number.parseInt(String(rObj["@_r"] ?? "0"), 10) - 1;
      const rowIdx = rowNum >= 0 ? rowNum : maxRow + 1;
      if (rowIdx >= MAX_SHEET_ROWS) {
        truncated = true;
        break;
      }
      const cells = asArray(rObj["c"]);
      let colCursor = 0;
      for (const cNode of cells) {
        const cObj = cNode as Record<string, unknown>;
        const ref = typeof cObj["@_r"] === "string" ? parseCellRef(cObj["@_r"]) : null;
        const rIdx = ref ? ref.row : rowIdx;
        const cIdx = ref ? ref.col : colCursor;
        colCursor = cIdx + 1;
        if (rIdx >= MAX_SHEET_ROWS || cIdx >= MAX_SHEET_COLS) {
          truncated = true;
          continue;
        }
        const type = String(cObj["@_t"] ?? "");
        const styleIdx = Number.parseInt(String(cObj["@_s"] ?? "-1"), 10);
        const hasFormula = cObj["f"] !== undefined;
        if (hasFormula) hasAnyFormula = true;
        const rawVal = cObj["v"] !== undefined ? extractRichText(cObj["v"]) : "";
        let text = "";
        let numeric = false;
        if (type === "s") {
          const idx = Number.parseInt(rawVal, 10);
          text = sharedStrings[idx] ?? "";
        } else if (type === "inlineStr") {
          text = extractRichText(cObj["is"]);
        } else if (type === "b") {
          text = rawVal === "1" ? "TRUE" : "FALSE";
        } else if (type === "str" || type === "e") {
          text = rawVal;
        } else if (rawVal !== "") {
          const num = Number(rawVal);
          const numFmtId = styleIdx >= 0 ? (styleNumFmtIds[styleIdx] ?? 0) : 0;
          const showSeconds = formatIncludesSeconds(numFmtId, customFmts);
          if (Number.isFinite(num) && isElapsedTimeNumFmt(numFmtId, customFmts)) {
            text = formatExcelDuration(num, showSeconds);
            numeric = true;
          } else if (Number.isFinite(num) && isDateNumFmt(numFmtId, customFmts)) {
            text = formatExcelDate(num, is1904, showSeconds);
          } else if (Number.isFinite(num) && (numFmtId === 9 || numFmtId === 10)) {
            text = `${(num * 100).toFixed(numFmtId === 10 ? 2 : 0)}%`;
            numeric = true;
          } else {
            text = rawVal;
            numeric = Number.isFinite(num);
            if (numeric && numFmtId !== 0 && numFmtId !== 1 && numFmtId !== 2 && numFmtId !== 3 && numFmtId !== 4) {
              hasDroppedNumberFormats = true;
            }
          }
        } else if (hasFormula) {
          const formula = extractRichText(cObj["f"]).trim();
          text = formula ? (formula.startsWith("=") ? formula : `=${formula}`) : "=(formula)";
          hasUncachedFormulas = true;
        }
        if (text !== "") {
          cellMap.set(`${rIdx}:${cIdx}`, { text, numeric });
          if (rIdx > maxRow) maxRow = rIdx;
          if (cIdx > maxCol) maxCol = cIdx;
        }
      }
    }

    if (maxRow < 0 || maxCol < 0) {
      sheetsHtml.push({ name, tableHtml: '<p class="sheet-empty">Empty worksheet.</p>', rows: 0, cols: 0 });
      continue;
    }

    if (totalCellsRendered >= MAX_TOTAL_CELLS) {
      truncated = true;
      sheetsHtml.push({
        name,
        rows: 0,
        cols: 0,
        tableHtml: '<p class="sheet-empty">Preview cell limit reached on earlier sheets.</p>',
      });
      continue;
    }

    const colCount = Math.min(maxCol + 1, MAX_SHEET_COLS);
    const rowCount = Math.min(maxRow + 1, MAX_SHEET_ROWS);
    const headerCells = Array.from({ length: colCount }, (_, c) => `<th scope="col">${indexToColLetters(c)}</th>`).join("");
    const bodyRows: string[] = [];

    for (let r = 0; r < rowCount; r += 1) {
      if (totalCellsRendered >= MAX_TOTAL_CELLS) {
        truncated = true;
        break;
      }
      const tds: string[] = [`<th scope="row" class="gutter mono">${r + 1}</th>`];
      for (let c = 0; c < colCount; c += 1) {
        const key = `${r}:${c}`;
        if (covered.has(key)) continue;
        const merge = merges.get(key);
        const cell = cellMap.get(key);
        const attrs = [
          merge && merge.colspan > 1 ? `colspan="${merge.colspan}"` : "",
          merge && merge.rowspan > 1 ? `rowspan="${merge.rowspan}"` : "",
          cell?.numeric ? 'class="num mono"' : "",
        ].filter(Boolean).join(" ");
        tds.push(`<td${attrs ? " " + attrs : ""}>${escapeHtml(cell?.text ?? "")}</td>`);
        totalCellsRendered += 1;
      }
      bodyRows.push(`<tr>${tds.join("")}</tr>`);
    }

    sheetsHtml.push({
      name,
      rows: rowCount,
      cols: colCount,
      tableHtml: `<div class="sheet-wrap"><table class="xlsx-grid" aria-label="${escapeHtml(name)}"><thead><tr><th scope="col" class="gutter">#</th>${headerCells}</tr></thead><tbody>${bodyRows.join("")}</tbody></table></div>`,
    });
  }

  if (sheetNodes.length > MAX_SHEETS) truncated = true;

  const extraCss = `
    .sheet-tabs { display: flex; gap: 4px; overflow-x: auto; padding: 8px 12px 0; background: var(--gm-surface); border-bottom: 1px solid var(--gm-border); }
    .sheet-tab {
      appearance: none; border: 1px solid transparent; border-bottom: none;
      background: transparent; color: var(--gm-muted); font: inherit; font-size: 12.5px;
      padding: 6px 12px; border-radius: 6px 6px 0 0; cursor: pointer; white-space: nowrap;
    }
    .sheet-tab:hover { color: var(--gm-ink); }
    .sheet-tab[aria-selected="true"] { background: #ffffff; color: #111827; font-weight: 600; border-color: #d1d5db; }
    .sheet-panel { flex: 1; background: #ffffff; color: #18181b; display: flex; flex-direction: column; }
    .sheet-panel[hidden] { display: none; }
    .sheet-wrap { flex: 1; overflow: auto; }
    .xlsx-grid { border-collapse: collapse; width: max-content; min-width: 100%; font-size: 12.5px; }
    .xlsx-grid th, .xlsx-grid td { border: 1px solid #e5e7eb; padding: 6px 10px; text-align: left; white-space: pre-wrap; max-width: 360px; overflow-wrap: anywhere; }
    .xlsx-grid thead th { position: sticky; top: 0; z-index: 2; background: #f3f4f6; color: #374151; font-weight: 600; border-color: #d1d5db; }
    .xlsx-grid .gutter { position: sticky; left: 0; z-index: 1; background: #f3f4f6; color: #6b7280; text-align: right; min-width: 40px; border-color: #d1d5db; }
    .xlsx-grid thead th.gutter { z-index: 3; }
    .xlsx-grid td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .sheet-empty { padding: 24px; color: #6b7280; font-style: italic; }
  `;

  const tabsHtml = sheetsHtml
    .map(
      (s, i) =>
        `<button type="button" class="sheet-tab" role="tab" id="tab-${i}" aria-controls="panel-${i}" aria-selected="${i === 0 ? "true" : "false"}" data-idx="${i}">${escapeHtml(s.name)}</button>`,
    )
    .join("");
  const panelsHtml = sheetsHtml
    .map(
      (s, i) =>
        `<section class="sheet-panel" role="tabpanel" id="panel-${i}" aria-labelledby="tab-${i}"${i === 0 ? "" : " hidden"}>${s.tableHtml}</section>`,
    )
    .join("");
  const notices: string[] = [];
  if (truncated) {
    notices.push(
      `Large workbook truncated for responsive preview (limits: ${MAX_SHEETS} sheets, ${MAX_SHEET_ROWS.toLocaleString()} rows/sheet, ${MAX_SHEET_COLS} columns, ${MAX_TOTAL_CELLS.toLocaleString()} total cells).`,
    );
  }
  if (hasUncachedFormulas) {
    notices.push("Some formula cells have no saved result in this workbook; showing formula expressions.");
  }
  if (fullCalcOnLoad && hasAnyFormula) {
    notices.push("Cached formula values may be out of date (workbook is marked for recalculation on open).");
  }
  if (hasDroppedNumberFormats) {
    notices.push("Some number formatting (such as currency or custom units) is not applied in preview.");
  }
  const xlsxEntryNames = Object.keys(entries);
  if (xlsxEntryNames.some(n => /^xl\/(?:drawings|chartsheets)\//i.test(n))) {
    notices.push("Embedded drawings or charts are not shown in preview.");
  }
  const notice = notices.length
    ? `<div class="office-notice" role="status">${notices.map(escapeHtml).join(" ")}</div>`
    : "";

  const body = `<div class="office-shell">
  <header class="office-bar">
    <div class="office-bar-left"><span class="office-tag tag-xlsx">XLSX</span><span class="office-name">${escapeHtml(fileName)}</span></div>
    <span class="office-meta">${sheetsHtml.length} sheet${sheetsHtml.length === 1 ? "" : "s"} · ${formatBytes(byteSize)}</span>
  </header>
  ${notice}
  <div class="sheet-tabs" role="tablist" aria-label="Worksheets">${tabsHtml}</div>
  ${panelsHtml}
</div>`;

  const script = `
    document.querySelectorAll('.sheet-tab').forEach(function(btn) {
      btn.addEventListener('click', function() {
        var idx = btn.getAttribute('data-idx');
        document.querySelectorAll('.sheet-tab').forEach(function(b) {
          b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
        });
        document.querySelectorAll('.sheet-panel').forEach(function(p) {
          p.hidden = p.id !== 'panel-' + idx;
        });
      });
    });
  `;
  return wrapDocument(fileName, extraCss, body, script);
}

type OrderedNode = Record<string, unknown> & { ":@"?: Record<string, string> };

function orderedText(nodes: unknown): string {
  if (!Array.isArray(nodes)) return "";
  return nodes
    .map(item => {
      if (!item || typeof item !== "object") return "";
      const rec = item as OrderedNode;
      if (rec["#text"] !== undefined) return String(rec["#text"]);
      for (const [k, v] of Object.entries(rec)) {
        if (k !== ":@") return orderedText(v);
      }
      return "";
    })
    .join("");
}

function findOrderedChild(nodes: OrderedNode[], tag: string): OrderedNode | undefined {
  return nodes.find(n => tag in n);
}

function collectOrderedParagraph(pChildren: OrderedNode[]): { html: string; plain: string; level: number } {
  let level = 0;
  const parts: string[] = [];
  const plains: string[] = [];
  for (const child of pChildren) {
    if ("a:pPr" in child) {
      level = Number.parseInt(child[":@"]?.["@_lvl"] ?? "0", 10) || 0;
    } else if ("a:r" in child) {
      const rChildren = asArray(child["a:r"] as OrderedNode[]);
      let bold = false;
      let italic = false;
      let text = "";
      for (const rc of rChildren) {
        if ("a:rPr" in rc) {
          bold = rc[":@"]?.["@_b"] === "1";
          italic = rc[":@"]?.["@_i"] === "1";
        } else if ("a:t" in rc) {
          text += orderedText(rc["a:t"]);
        }
      }
      if (!text) continue;
      plains.push(text);
      let frag = escapeHtml(text);
      if (bold) frag = `<strong>${frag}</strong>`;
      if (italic) frag = `<em>${frag}</em>`;
      parts.push(frag);
    } else if ("a:br" in child) {
      parts.push("<br>");
      plains.push("\n");
    } else if ("a:fld" in child) {
      const fChildren = asArray(child["a:fld"] as OrderedNode[]);
      let text = "";
      for (const fc of fChildren) {
        if ("a:t" in fc) text += orderedText(fc["a:t"]);
      }
      if (text) {
        plains.push(text);
        parts.push(escapeHtml(text));
      }
    }
  }
  return { html: parts.join(""), plain: plains.join("").trim(), level };
}

function extractOrderedSpPhType(spChildren: OrderedNode[]): string {
  const nvSpPr = findOrderedChild(spChildren, "p:nvSpPr");
  if (!nvSpPr) return "";
  const nvPr = findOrderedChild(asArray(nvSpPr["p:nvSpPr"] as OrderedNode[]), "p:nvPr");
  if (!nvPr) return "";
  const ph = findOrderedChild(asArray(nvPr["p:nvPr"] as OrderedNode[]), "p:ph");
  return ph?.[":@"]?.["@_type"] ?? "";
}

function extractOrderedTxBodyParagraphs(children: OrderedNode[], bodyTag: string): { html: string; plain: string; level: number }[] {
  const txBody = findOrderedChild(children, bodyTag);
  if (!txBody) return [];
  const paragraphs: { html: string; plain: string; level: number }[] = [];
  for (const tc of asArray(txBody[bodyTag] as OrderedNode[])) {
    if ("a:p" in tc) {
      const p = collectOrderedParagraph(asArray(tc["a:p"] as OrderedNode[]));
      if (p.plain.length > 0) paragraphs.push(p);
    }
  }
  return paragraphs;
}

function extractOrderedPicEmbed(picChildren: OrderedNode[]): string | undefined {
  const blipFill = findOrderedChild(picChildren, "p:blipFill");
  if (!blipFill) return undefined;
  const blip = findOrderedChild(asArray(blipFill["p:blipFill"] as OrderedNode[]), "a:blip");
  return blip?.[":@"]?.["@_r:embed"];
}

function renderOrderedTable(tblChildren: OrderedNode[]): string {
  const rows: string[] = [];
  let rIdx = 0;
  for (const child of tblChildren) {
    if (!("a:tr" in child)) continue;
    const cells: string[] = [];
    for (const tcNode of asArray(child["a:tr"] as OrderedNode[])) {
      if (!("a:tc" in tcNode)) continue;
      const paragraphs = extractOrderedTxBodyParagraphs(asArray(tcNode["a:tc"] as OrderedNode[]), "a:txBody");
      const text = paragraphs.map(p => p.html).filter(Boolean).join("<br>");
      const tag = rIdx === 0 ? "th" : "td";
      cells.push(`<${tag}>${text}</${tag}>`);
    }
    rows.push(`<tr>${cells.join("")}</tr>`);
    rIdx += 1;
  }
  return rows.length > 0 ? `<table class="slide-table"><tbody>${rows.join("")}</tbody></table>` : "";
}

function guessImageMime(path: string): string | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  return null;
}

function convertPptx(entries: Record<string, Uint8Array>, fileName: string, byteSize: number): string {
  const presDoc = readXmlEntry(entries, "ppt/presentation.xml");
  if (!presDoc) {
    throw new OfficePreviewError("office_conversion_failed", "Presentation metadata is missing from this .pptx file.");
  }
  const pres = presDoc["p:presentation"] as Record<string, unknown> | undefined;
  const sldSz = pres?.["p:sldSz"] as Record<string, string> | undefined;
  const cx = Number.parseInt(sldSz?.["@_cx"] ?? "9144000", 10) || 9144000;
  const cy = Number.parseInt(sldSz?.["@_cy"] ?? "5143500", 10) || 5143500;
  const aspectRatio = `${cx} / ${cy}`;

  const presRels = parseRelationships(entries, "ppt/_rels/presentation.xml.rels");
  const slideIds = asArray((pres?.["p:sldIdLst"] as Record<string, unknown> | undefined)?.["p:sldId"]);
  if (slideIds.length === 0) {
    throw new OfficePreviewError("office_conversion_failed", "No slides found in this .pptx file.");
  }

  let embeddedBytes = 0;
  let skippedImages = 0;
  let truncated = slideIds.length > MAX_SLIDES;
  const slides: { index: number; contentHtml: string; notesText: string }[] = [];

  for (const [idx, sldId] of slideIds.slice(0, MAX_SLIDES).entries()) {
    const rid = (sldId as Record<string, string>)["@_r:id"];
    const rel = rid ? presRels.get(rid) : undefined;
    if (!rel) continue;
    const slidePath = resolveRelTarget("ppt", rel.target);
    const rawSlideBytes = entries[slidePath];
    if (!rawSlideBytes) continue;
    const rawSlideXml = Buffer.from(rawSlideBytes.buffer, rawSlideBytes.byteOffset, rawSlideBytes.byteLength).toString("utf8");
    if (DISALLOWED_XML_RE.test(rawSlideXml)) {
      throw new OfficePreviewError("office_conversion_failed", "Office document contains disallowed XML entity declarations.");
    }
    const orderedSlide = orderedXmlParser.parse(rawSlideXml) as OrderedNode[];
    const sldNode = findOrderedChild(orderedSlide, "p:sld");
    const cSldNode = sldNode ? findOrderedChild(asArray(sldNode["p:sld"] as OrderedNode[]), "p:cSld") : undefined;
    const spTreeNode = cSldNode ? findOrderedChild(asArray(cSldNode["p:cSld"] as OrderedNode[]), "p:spTree") : undefined;
    if (!spTreeNode) continue;

    const slideFile = slidePath.split("/").pop() ?? "";
    const slideDir = slidePath.slice(0, Math.max(0, slidePath.lastIndexOf("/")));
    const slideRels = parseRelationships(entries, `${slideDir}/_rels/${slideFile}.rels`);

    const blocks: string[] = [];

    const walkSlideNodes = (nodes: OrderedNode[], depth = 0): void => {
      if (depth > 20) return;
      for (const node of nodes) {
        if ("mc:AlternateContent" in node) {
          const acChildren = asArray(node["mc:AlternateContent"] as OrderedNode[]);
          const fallback = findOrderedChild(acChildren, "mc:Fallback");
          const choice = findOrderedChild(acChildren, "mc:Choice");
          const beforeLen = blocks.length;
          if (fallback) {
            walkSlideNodes(asArray(fallback["mc:Fallback"] as OrderedNode[]), depth + 1);
          }
          if (blocks.length === beforeLen && choice) {
            walkSlideNodes(asArray(choice["mc:Choice"] as OrderedNode[]), depth + 1);
          }
          continue;
        }
        if ("p:grpSp" in node) {
          walkSlideNodes(asArray(node["p:grpSp"] as OrderedNode[]), depth + 1);
          continue;
        }
        if ("p:sp" in node) {
          const spChildren = asArray(node["p:sp"] as OrderedNode[]);
          const phType = extractOrderedSpPhType(spChildren);
          const paragraphs = extractOrderedTxBodyParagraphs(spChildren, "p:txBody");
          if (paragraphs.length === 0) continue;
          if (phType === "title" || phType === "ctrTitle") {
            blocks.push(`<h2 class="slide-title">${paragraphs.map(p => p.html).join("<br>")}</h2>`);
          } else if (phType === "subTitle") {
            blocks.push(`<p class="slide-subtitle">${paragraphs.map(p => p.html).join("<br>")}</p>`);
          } else if (paragraphs.length === 1 && paragraphs[0]!.level === 0) {
            blocks.push(`<p class="slide-text">${paragraphs[0]!.html}</p>`);
          } else {
            const items = paragraphs
              .map(p => `<li style="margin-left:${Math.min(p.level, 4) * 16}px">${p.html}</li>`)
              .join("");
            blocks.push(`<ul class="slide-bullets">${items}</ul>`);
          }
          continue;
        }
        if ("p:pic" in node) {
          const embedId = extractOrderedPicEmbed(asArray(node["p:pic"] as OrderedNode[]));
          const imgRel = embedId ? slideRels.get(embedId) : undefined;
          if (!imgRel) continue;
          const imgPath = resolveRelTarget(slideDir, imgRel.target);
          const mime = guessImageMime(imgPath);
          const rawImg = mime ? entries[imgPath] : undefined;
          if (!mime || !rawImg) {
            skippedImages += 1;
            blocks.push('<p class="slide-placeholder">Image not shown in preview (unsupported format).</p>');
            continue;
          }
          if (embeddedBytes + rawImg.byteLength > MAX_EMBEDDED_IMAGE_TOTAL_BYTES) {
            skippedImages += 1;
            blocks.push('<p class="slide-placeholder">Image omitted (preview size limit reached).</p>');
            continue;
          }
          embeddedBytes += rawImg.byteLength;
          const b64 = Buffer.from(rawImg.buffer, rawImg.byteOffset, rawImg.byteLength).toString("base64");
          blocks.push(`<figure class="slide-pic"><img src="data:${mime};base64,${b64}" alt="Slide ${idx + 1} image" /></figure>`);
          continue;
        }
        if ("p:graphicFrame" in node) {
          const gfChildren = asArray(node["p:graphicFrame"] as OrderedNode[]);
          const graphic = findOrderedChild(gfChildren, "a:graphic");
          const graphicData = graphic
            ? findOrderedChild(asArray(graphic["a:graphic"] as OrderedNode[]), "a:graphicData")
            : undefined;
          if (!graphicData) continue;
          const gdChildren = asArray(graphicData["a:graphicData"] as OrderedNode[]);
          const tblNode = findOrderedChild(gdChildren, "a:tbl");
          if (tblNode) {
            const tableHtml = renderOrderedTable(asArray(tblNode["a:tbl"] as OrderedNode[]));
            if (tableHtml) blocks.push(tableHtml);
          } else {
            const uri = String(graphicData[":@"]?.["@_uri"] ?? "").toLowerCase();
            if (gdChildren.some(c => "c:chart" in c || "cx:chart" in c) || uri.includes("/chart")) {
              blocks.push('<p class="slide-placeholder">Chart not shown in preview.</p>');
            } else if (gdChildren.some(c => "dgm:relIds" in c) || uri.includes("/diagram")) {
              blocks.push('<p class="slide-placeholder">Diagram not shown in preview.</p>');
            } else {
              blocks.push('<p class="slide-placeholder">Embedded graphic not shown in preview.</p>');
            }
          }
          continue;
        }
      }
    };

    walkSlideNodes(asArray(spTreeNode["p:spTree"] as OrderedNode[]));
    if (/<m:oMath(?:Para)?\b/.test(rawSlideXml)) {
      blocks.push('<p class="slide-placeholder">Equation not shown in preview.</p>');
    }

    // Speaker notes (ordered walk so line breaks and fields stay in order)
    let notesText = "";
    for (const relEntry of slideRels.values()) {
      if (!relEntry.type.includes("notesSlide")) continue;
      const notesPath = resolveRelTarget(slideDir, relEntry.target);
      const rawNotesBytes = entries[notesPath];
      if (!rawNotesBytes) break;
      const rawNotesXml = Buffer.from(rawNotesBytes.buffer, rawNotesBytes.byteOffset, rawNotesBytes.byteLength).toString("utf8");
      if (DISALLOWED_XML_RE.test(rawNotesXml)) {
        throw new OfficePreviewError("office_conversion_failed", "Office document contains disallowed XML entity declarations.");
      }
      const orderedNotes = orderedXmlParser.parse(rawNotesXml) as OrderedNode[];
      const notesNode = findOrderedChild(orderedNotes, "p:notes");
      const nCSld = notesNode ? findOrderedChild(asArray(notesNode["p:notes"] as OrderedNode[]), "p:cSld") : undefined;
      const nSpTree = nCSld ? findOrderedChild(asArray(nCSld["p:cSld"] as OrderedNode[]), "p:spTree") : undefined;
      const noteParts: string[] = [];
      for (const child of asArray(nSpTree?.["p:spTree"] as OrderedNode[])) {
        if (!("p:sp" in child)) continue;
        const spChildren = asArray(child["p:sp"] as OrderedNode[]);
        if (extractOrderedSpPhType(spChildren) === "sldNum") continue;
        for (const p of extractOrderedTxBodyParagraphs(spChildren, "p:txBody")) {
          if (p.plain) noteParts.push(p.plain);
        }
      }
      notesText = noteParts.join("\n").trim();
      break;
    }

    slides.push({
      index: idx + 1,
      contentHtml: blocks.join("") || '<p class="paper-empty">Empty slide.</p>',
      notesText,
    });
  }

  const total = slides.length;
  const extraCss = `
    .deck-controls { display: flex; align-items: center; gap: 6px; }
    .deck-btn {
      appearance: none; border: 1px solid var(--gm-border-strong); background: var(--gm-elevated);
      color: var(--gm-ink); font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 6px; cursor: pointer;
    }
    .deck-btn:disabled { opacity: 0.45; cursor: default; }
    .deck-btn[aria-pressed="true"] { border-color: var(--gm-accent); color: #a7f3d0; }
    .slide-item { width: 100%; max-width: 820px; display: flex; flex-direction: column; gap: 10px; }
    .slide-item[hidden] { display: none; }
    .slide-card {
      width: 100%; min-height: 240px; aspect-ratio: ${aspectRatio};
      background: #ffffff; color: #18181b; border-radius: 8px;
      box-shadow: 0 3px 14px rgba(0, 0, 0, 0.4);
      padding: 28px 34px; display: flex; flex-direction: column; justify-content: space-between;
      overflow: auto;
    }
    .slide-body { display: flex; flex-direction: column; gap: 10px; }
    .slide-title { margin: 0; font-size: 22px; font-weight: 700; color: #111827; line-height: 1.25; }
    .slide-subtitle { margin: 0; font-size: 15px; color: #4b5563; }
    .slide-text { margin: 0; font-size: 14px; color: #1f2937; }
    .slide-bullets { margin: 4px 0; padding-left: 20px; font-size: 14px; color: #1f2937; line-height: 1.6; }
    .slide-pic { margin: 6px 0; }
    .slide-pic img { max-width: 100%; max-height: 320px; height: auto; border-radius: 4px; }
    .slide-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    .slide-table th, .slide-table td { border: 1px solid #d1d5db; padding: 6px 8px; text-align: left; }
    .slide-table th { background: #f3f4f6; font-weight: 600; }
    .slide-placeholder { margin: 6px 0; padding: 10px 12px; border-radius: 6px; background: #f3f4f6; border: 1px dashed #d1d5db; color: #4b5563; font-size: 12.5px; }
    .slide-foot { display: flex; justify-content: space-between; font-size: 11px; color: #6b7280; padding-top: 12px; margin-top: auto; border-top: 1px solid #f3f4f6; }
    .slide-notes {
      padding: 10px 14px; border-radius: 8px; background: var(--gm-surface);
      border: 1px solid var(--gm-border); color: #d4d4d8; font-size: 12.5px; white-space: pre-wrap;
    }
    .slide-notes summary { cursor: pointer; font-weight: 600; color: var(--gm-ink); }
    .deck-footer {
      position: sticky; bottom: 0; z-index: 20;
      display: flex; align-items: center; justify-content: center; gap: 14px;
      padding: 10px 14px; background: var(--gm-surface); border-top: 1px solid var(--gm-border);
      font-size: 12.5px;
    }
    @media (max-width: 600px) {
      .slide-card { aspect-ratio: auto; padding: 18px 16px; }
      .slide-title { font-size: 18px; }
    }
  `;

  const slidesHtml = slides
    .map(
      (s, i) => `<section class="slide-item" data-slide="${i}"${i === 0 ? "" : " hidden"}>
        <article class="slide-card" aria-label="Slide ${s.index} of ${total}">
          <div class="slide-body">${s.contentHtml}</div>
          <div class="slide-foot"><span>${escapeHtml(fileName)}</span><span>${s.index} / ${total}</span></div>
        </article>
        ${s.notesText ? `<details class="slide-notes" open><summary>Speaker notes</summary><p>${escapeHtml(s.notesText)}</p></details>` : ""}
      </section>`,
    )
    .join("");
  const pptNotices: string[] = [];
  if (truncated) pptNotices.push(`Showing first ${MAX_SLIDES} slides of ${slideIds.length}.`);
  if (skippedImages > 0) {
    pptNotices.push(`${skippedImages} embedded image${skippedImages === 1 ? "" : "s"} skipped (unsupported format or size limit).`);
  }
  const notice = pptNotices.length
    ? `<div class="office-notice" role="status">${pptNotices.map(escapeHtml).join(" ")}</div>`
    : "";

  const body = `<div class="office-shell">
  <header class="office-bar">
    <div class="office-bar-left"><span class="office-tag tag-pptx">PPTX</span><span class="office-name">${escapeHtml(fileName)}</span></div>
    <div class="deck-controls">
      <button type="button" class="deck-btn" id="mode-all" aria-pressed="false">All slides</button>
      <span class="office-meta" id="slide-counter">1 / ${total}</span>
    </div>
  </header>
  ${notice}
  <main class="office-canvas">${slidesHtml}</main>
  <footer class="deck-footer" id="deck-footer">
    <button type="button" class="deck-btn" id="prev-slide" disabled>Previous</button>
    <span id="footer-counter">1 / ${total}</span>
    <button type="button" class="deck-btn" id="next-slide"${total <= 1 ? " disabled" : ""}>Next</button>
  </footer>
</div>`;

  const script = `
    (function() {
      var slides = Array.prototype.slice.call(document.querySelectorAll('.slide-item'));
      var total = slides.length;
      var current = 0;
      var showAll = false;
      var prev = document.getElementById('prev-slide');
      var next = document.getElementById('next-slide');
      var modeBtn = document.getElementById('mode-all');
      var footer = document.getElementById('deck-footer');
      var c1 = document.getElementById('slide-counter');
      var c2 = document.getElementById('footer-counter');
      function update() {
        slides.forEach(function(el, i) { el.hidden = !showAll && i !== current; });
        var label = showAll ? (total + ' slides') : ((current + 1) + ' / ' + total);
        if (c1) c1.textContent = label;
        if (c2) c2.textContent = (current + 1) + ' / ' + total;
        if (prev) prev.disabled = current <= 0;
        if (next) next.disabled = current >= total - 1;
        if (footer) footer.style.display = showAll ? 'none' : 'flex';
        if (modeBtn) modeBtn.setAttribute('aria-pressed', showAll ? 'true' : 'false');
      }
      if (prev) prev.addEventListener('click', function() { if (current > 0) { current -= 1; update(); } });
      if (next) next.addEventListener('click', function() { if (current < total - 1) { current += 1; update(); } });
      if (modeBtn) modeBtn.addEventListener('click', function() { showAll = !showAll; update(); });
      window.addEventListener('keydown', function(e) {
        if (showAll) return;
        if (e.key === 'ArrowRight' && current < total - 1) { current += 1; update(); }
        if (e.key === 'ArrowLeft' && current > 0) { current -= 1; update(); }
      });
    })();
  `;

  return wrapDocument(fileName, extraCss, body, script);
}

export async function convertOfficeBuffer(
  buffer: Buffer,
  ext: OfficeExtension,
  fileName: string,
): Promise<string> {
  const entries = safeUnzip(buffer);
  if (ext === "docx") return convertDocx(entries, fileName, buffer.length);
  if (ext === "xlsx") return convertXlsx(entries, fileName, buffer.length);
  return convertPptx(entries, fileName, buffer.length);
}
