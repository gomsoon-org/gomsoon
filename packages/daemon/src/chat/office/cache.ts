import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type OfficeExtension } from "./errors.js";
import { OFFICE_CONVERTER_VERSION } from "./render.js";
import { runIsolatedOfficeWorker } from "./sandbox.js";

export const DEFAULT_OFFICE_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256 MB

export interface CachedOfficePreview {
  cacheKey: string;
  html: Buffer;
}

export interface OfficePreviewCacheOptions {
  cacheDir: string;
  maxBytes?: number;
  converter?: (buffer: Buffer, ext: OfficeExtension, fileName: string) => Promise<string>;
}

export function resolveOfficeCacheMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["GOMSOON_OFFICE_CACHE_MAX_BYTES"];
  if (!raw) return DEFAULT_OFFICE_CACHE_MAX_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_OFFICE_CACHE_MAX_BYTES;
}

export class OfficePreviewCache {
  private readonly cacheDir: string;
  private readonly maxBytes: number;
  private readonly converter: (buffer: Buffer, ext: OfficeExtension, fileName: string) => Promise<string>;
  private readonly inflight = new Map<string, Promise<CachedOfficePreview>>();

  constructor(options: OfficePreviewCacheOptions) {
    this.cacheDir = options.cacheDir;
    this.maxBytes = options.maxBytes ?? resolveOfficeCacheMaxBytes();
    this.converter = options.converter ?? ((buf, ext, name) => runIsolatedOfficeWorker(buf, ext, name));
  }

  computeKey(buffer: Buffer, ext: OfficeExtension, fileName: string): string {
    return createHash("sha256")
      .update(OFFICE_CONVERTER_VERSION)
      .update("\0")
      .update(ext)
      .update("\0")
      .update(fileName)
      .update("\0")
      .update(buffer)
      .digest("hex");
  }

  async getOrConvert(buffer: Buffer, ext: OfficeExtension, fileName: string): Promise<CachedOfficePreview> {
    const cacheKey = this.computeKey(buffer, ext, fileName);
    const cached = await this.readHit(cacheKey);
    if (cached) return { cacheKey, html: cached };

    const existing = this.inflight.get(cacheKey);
    if (existing) return existing;

    const task = this.convertAndStore(cacheKey, buffer, ext, fileName).finally(() => {
      this.inflight.delete(cacheKey);
    });
    this.inflight.set(cacheKey, task);
    return task;
  }

  private entryPath(cacheKey: string): string {
    return join(this.cacheDir, `${cacheKey}.html`);
  }

  private async readHit(cacheKey: string): Promise<Buffer | null> {
    const filePath = this.entryPath(cacheKey);
    try {
      const data = await readFile(filePath);
      if (data.byteLength === 0) return null;
      const now = new Date();
      void utimes(filePath, now, now).catch(() => undefined);
      return data;
    } catch {
      return null;
    }
  }

  private async convertAndStore(
    cacheKey: string,
    buffer: Buffer,
    ext: OfficeExtension,
    fileName: string,
  ): Promise<CachedOfficePreview> {
    const htmlStr = await this.converter(buffer, ext, fileName);
    const html = Buffer.from(htmlStr, "utf8");

    // If a single preview exceeds maxBytes, return it without persisting to disk.
    if (html.byteLength <= this.maxBytes) {
      const tmpPath = join(this.cacheDir, `.${cacheKey}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
      const finalPath = this.entryPath(cacheKey);
      try {
        await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
        await writeFile(tmpPath, html, { mode: 0o600 });
        await rename(tmpPath, finalPath);
        await this.evictIfNeeded(cacheKey).catch(() => undefined);
      } catch {
        await rm(tmpPath, { force: true }).catch(() => undefined);
      }
    }

    return { cacheKey, html };
  }

  private async evictIfNeeded(keepKey: string): Promise<void> {
    const names = await readdir(this.cacheDir);
    const entries: { path: string; key: string; size: number; mtimeMs: number }[] = [];
    let total = 0;

    for (const name of names) {
      if (!name.endsWith(".html")) continue;
      const full = join(this.cacheDir, name);
      const info = await stat(full).catch(() => null);
      if (!info || !info.isFile()) continue;
      total += info.size;
      entries.push({ path: full, key: name.slice(0, -5), size: info.size, mtimeMs: info.mtimeMs });
    }

    if (total <= this.maxBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);

    for (const entry of entries) {
      if (total <= this.maxBytes) break;
      if (entry.key === keepKey) continue;
      await rm(entry.path, { force: true }).catch(() => undefined);
      total -= entry.size;
    }
  }
}
