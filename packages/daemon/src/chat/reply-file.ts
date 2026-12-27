import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, normalize, relative, sep } from "node:path";
import { ATTACHMENT_CHUNK_BYTES, MAX_ATTACHMENT_BYTES, parseInlineTokens } from "@gomsoon/protocol";
import { z } from "zod";

const request = z.object({
  messageId: z.string(),
  path: z.string().min(1).max(4096),
  offset: z.number().int().min(0).max(MAX_ATTACHMENT_BYTES),
});

const types = new Map(Object.entries({
  html: "text/html", htm: "text/html", pdf: "application/pdf",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml",
}));
const text = new Set("txt md markdown csv tsv json jsonl xml yaml yml toml log css js jsx ts tsx mjs cjs py rb rs go java kt swift sh sql vue svelte c h cpp hpp cs php dart lua r scala diff patch ini tex rst".split(" "));

function linked(source: string, path: string): boolean {
  return parseInlineTokens(source).some(token =>
    token.kind === "local" ? token.path === path :
    (token.kind === "bold" || token.kind === "italic") && linked(token.value, path));
}

type ReplySession = { cwd: string; messages: readonly {id: string; role: string; text: string}[] };

export async function readReplyFile(session: ReplySession, input: unknown) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return null;
  const { messageId, path: href, offset } = parsed.data;
  const message = session.messages.find(m => m.id === messageId);
  if (message?.role !== "assistant" || !linked(message.text, href)) return null;
  let path = href;
  try {
    // A literal filename wins over a line reference or URL escape.
    if (/(:\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$|%[\da-f]{2}/i.test(href)) {
      const literal = await lstat(href).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!literal) {
        path = href.replace(/(:\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, "");
        if (!/%(2f|5c)/i.test(path)) path = decodeURIComponent(path);
      }
    }
  } catch {
    return null;
  }
  const ext = extname(path).slice(1).toLowerCase();
  const mime = types.get(ext) ?? (text.has(ext) || /^(Dockerfile|Makefile|LICENSE|README)$/.test(basename(path)) ? "text/plain" : null);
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
      if (!info.isFile() || info.size > MAX_ATTACHMENT_BYTES || offset > info.size) return null;
      const buffer = Buffer.alloc(Math.min(ATTACHMENT_CHUNK_BYTES, info.size - offset));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      if (bytesRead !== buffer.length) return null;
      return { data: buffer.toString("base64"), size: info.size, mime, version: [info.dev, info.ino, info.mtimeMs].join(":") };
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
