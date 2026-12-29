import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { nestedRepositories } from "./inspect.js";

const reads = vi.hoisted(() => ({ active: 0, peak: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async readdir(...args: Parameters<typeof fs.readdir>) {
      reads.peak = Math.max(reads.peak, ++reads.active);
      try {
        return await fs.readdir(...args);
      } finally {
        reads.active--;
      }
    },
  };
});

it("overlaps a bounded number of archive reads and checks every batch", async () => {
  const root = mkdtempSync(join(tmpdir(), "archive-scan-"));
  try {
    const repos = Array.from({ length: 65 }, (_, i) => "build/" + i);
    for (const repo of repos) mkdirSync(join(root, repo, ".git"), { recursive: true });
    expect(await nestedRepositories(root)).toEqual(repos.sort());
    expect(reads.peak).toBeGreaterThan(1);
    expect(reads.peak).toBeLessThanOrEqual(16);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
