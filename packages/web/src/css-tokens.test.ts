import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.resolve(__dirname);

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe("web CSS custom properties", () => {
  it("resolves every var(--token) referenced in stylesheets to a defined token", () => {
    const cssFiles = walkFiles(SRC_ROOT, [".css"]);
    const tsFiles = walkFiles(SRC_ROOT, [".ts", ".tsx"]);

    const defined = new Set<string>();
    for (const file of cssFiles) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(/(?<![\w-])(--[a-zA-Z0-9_-]+)\s*:/g)) {
        defined.add(match[1]);
      }
    }
    for (const file of tsFiles) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(/["'](--[a-zA-Z0-9_-]+)["']/g)) {
        defined.add(match[1]);
      }
    }

    const undefinedRefs: string[] = [];
    for (const file of cssFiles) {
      const rel = path.relative(SRC_ROOT, file);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        for (const match of line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
          const token = match[1];
          if (!defined.has(token)) {
            undefinedRefs.push(`${rel}:${idx + 1} references undefined ${token}`);
          }
        }
      });
    }

    expect(undefinedRefs).toEqual([]);
  });

  it("gives .subagents-screen-phone an opaque background color backed by a defined :root token", () => {
    const stylesCss = fs.readFileSync(path.join(SRC_ROOT, "styles.css"), "utf8");
    const subagentsCss = fs.readFileSync(path.join(SRC_ROOT, "components/subagents-pane.css"), "utf8");

    const rootTokens = new Map<string, string>();
    for (const match of stylesCss.matchAll(/(?<![\w-])(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
      rootTokens.set(match[1], match[2].trim());
    }

    const blockMatch = subagentsCss.match(/\.subagents-screen-phone\s*\{([^}]*)\}/);
    expect(blockMatch).not.toBeNull();
    const block = blockMatch![1];

    const bgMatch = block.match(/(?:^|[\s;])background(?:-color)?\s*:\s*([^;]+);/);
    expect(bgMatch).not.toBeNull();
    const rawBg = bgMatch![1].trim();
    const varMatch = rawBg.match(/^var\(\s*(--[a-zA-Z0-9_-]+)/);
    const resolvedBg = varMatch ? rootTokens.get(varMatch[1]) : rawBg;

    expect(resolvedBg).toBeTruthy();
    expect(resolvedBg).not.toBe("transparent");
    expect(block).toMatch(/overscroll-behavior\s*:\s*contain/);
  });
});
