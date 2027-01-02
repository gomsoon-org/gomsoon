import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, normalize, relative, sep } from "node:path";
import { ATTACHMENT_CHUNK_BYTES, expandHomeLocalPath, LOCAL_LINE_SUFFIX_RE, MAX_ATTACHMENT_BYTES, parseCodeSpanTokens, parseInlineTokens } from "@gomsoon/protocol";
import { z } from "zod";
import { OfficePreviewCache } from "./office/cache.js";
import { isOfficeExtension, OfficePreviewError } from "./office/errors.js";

const request = z.object({
  messageId: z.string(),
  path: z.string().min(1).max(4096),
  offset: z.number().int().min(0).max(MAX_ATTACHMENT_BYTES),
});

const types = new Map(Object.entries({
  html: "text/html", htm: "text/html", pdf: "application/pdf",
  md: "text/markdown", markdown: "text/markdown",
  csv: "text/csv", tsv: "text/tab-separated-values",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml",
}));
const text = new Set("txt json jsonl xml yaml yml toml log css js jsx ts tsx mjs cjs py rb rs go java kt swift sh sql vue svelte c h cpp hpp cs php dart lua r scala diff patch ini tex rst".split(" "));

function linked(source: string, path: string, cwd?: string): boolean {
  const options = cwd ? { cwd } : undefined;
  return parseInlineTokens(source, options).some(token =>
    token.kind === "local" ? token.path === path :
    token.kind === "code" ? parseCodeSpanTokens(token.value, options).some(part => part.kind === "local" && part.path === path) :
    (token.kind === "bold" || token.kind === "italic") && linked(token.value, path, cwd));
}

type ReplySession = { cwd: string; messages: readonly {id: string; role: string; text: string}[] };
export type ReadReplyFileOptions = { officeCache?: OfficePreviewCache };

let fallbackOfficeCache: OfficePreviewCache | null = null;
function defaultOfficeCache(): OfficePreviewCache {
  if (!fallbackOfficeCache) {
    const home = process.env["GOMSOON_HOME"] ?? join(homedir(), ".gomsoon");
    fallbackOfficeCache = new OfficePreviewCache({ cacheDir: join(home, "cache", "office-preview") });
  }
  return fallbackOfficeCache;
}

export async function readReplyFile(session: ReplySession, input: unknown, options?: ReadReplyFileOptions) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return null;
  const { messageId, path: href, offset } = parsed.data;
  const message = session.messages.find(m => m.id === messageId);
  if (message?.role !== "assistant" || !linked(message.text, href, session.cwd)) return null;
  let path = expandHomeLocalPath(href, homedir());
  if (!path) return null;
  try {
    // A literal filename wins over a line reference or URL escape.
    if (LOCAL_LINE_SUFFIX_RE.test(path) || /%[\da-f]{2}/i.test(path)) {
      const literal = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!literal) {
        path = path.replace(LOCAL_LINE_SUFFIX_RE, "");
        if (!/%(2f|5c)/i.test(path)) path = decodeURIComponent(path);
      }
    }
  } catch {
    return null;
  }
  const ext = extname(path).slice(1).toLowerCase();
  const officeExt = isOfficeExtension(ext) ? ext : null;
  const mime = officeExt
    ? "text/html"
    : types.get(ext) ?? (text.has(ext) || /^(Dockerfile|Makefile|LICENSE|README)$/.test(basename(path)) ? "text/plain" : null);
  if (!mime || normalize(path) !== path || basename(path).startsWith(".")) return null;
  try {
    // Resolve system aliases such as /tmp on macOS, but never follow a file link.
    const parent = await realpath(dirname(path));
    const roots = [session.cwd, tmpdir(), "/tmp", ...["Documents", "Desktop", "Downloads", "Pictures"].map(d => join(homedir(), d))];
    const allowed = await Promise.all(roots.map(async root => {
      if (root === "/" || root === homedir()) return false;
      const base = await realpath(root).catch(() => null);
      if (!base || base === "/" || base === homedir()) return false;
      return !relative(base, parent).split(sep).some(part => part.startsWith("."));
    }));
    if (!allowed.some(Boolean)) return null;
    const file = await open(join(parent, basename(path)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_ATTACHMENT_BYTES) return null;
      if (officeExt) {
        const rawBuffer = Buffer.alloc(info.size);
        let filled = 0;
        while (filled < info.size) {
          const { bytesRead } = await file.read(rawBuffer, filled, info.size - filled, filled);
          if (bytesRead <= 0) return null;
          filled += bytesRead;
        }
        const cache = options?.officeCache ?? defaultOfficeCache();
        const converted = await cache.getOrConvert(rawBuffer, officeExt, basename(path));
        if (offset > converted.html.byteLength) return null;
        const slice = converted.html.subarray(offset, Math.min(converted.html.byteLength, offset + ATTACHMENT_CHUNK_BYTES));
        return {
          data: slice.toString("base64"),
          size: converted.html.byteLength,
          mime: "text/html",
          version: `office:${converted.cacheKey}`,
        };
      }
      if (offset > info.size) return null;
      const buffer = Buffer.alloc(Math.min(ATTACHMENT_CHUNK_BYTES, info.size - offset));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      if (bytesRead !== buffer.length) return null;
      return { data: buffer.toString("base64"), size: info.size, mime, version: [info.dev, info.ino, info.mtimeMs].join(":") };
    } finally {
      await file.close();
    }
  } catch (err) {
    if (err instanceof OfficePreviewError) throw err;
    return null;
  }
}
