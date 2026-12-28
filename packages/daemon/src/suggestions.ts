import { opendir, open, readdir, realpath, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ChatSessionProvider, FolderListing, PromptSuggestion } from "@gomsoon/protocol";
import type { AccountRoots } from "./accounts/isolation.js";

export async function folders(home: string, input: string | null, offset: number): Promise<FolderListing> {
  if (input && !isAbsolute(input)) throw new Error("Expected an absolute path");
  const path = resolve(input || home);
  const names = (await readdir(path, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => entry.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const page = names.slice(offset, offset + 150);
  return { path, parent: dirname(path) === path ? null : dirname(path),
    folders: page.map(name => join(path, name)), more: names.length > offset + page.length };
}

async function skill(folder: string, name: string): Promise<PromptSuggestion | null> {
  const path = join(folder, name, "SKILL.md");
  if (!(await lstat(path)).isFile()) return null;
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(buffer.toString("utf8", 0, bytesRead))?.[1] ?? "";
    if (/^(?:user-invocable:\s*false|disable-slash-command:\s*true)\s*$/mi.test(header)) return null;
    const description = /^description:[ \t]*(.+)$/m.exec(header)?.[1]?.trim().replace(/^["']|["']$/g, "");
    return { name, kind: "skill", description: description?.slice(0, 180) };
  } finally { await file.close(); }
}

const token = /^[\w][\w.:-]*$/;

interface CommandSource {
  project: string[];
  user: string[];
  directory: string;
  extension: string;
  prefix?: string;
  nested?: "flat" | "namespaced";
}

async function addCommands(
  dir: string, source: CommandSource, items: Map<string, PromptSuggestion>, prefix = source.prefix ?? "", depth = 0,
) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && source.nested && depth < 8 && token.test(entry.name)) {
      const next = source.nested === "namespaced" ? prefix + entry.name + ":" : prefix;
      await addCommands(join(dir, entry.name), source, items, next, depth + 1);
    }
    if (!entry.isFile() || !entry.name.endsWith(source.extension)) continue;
    const stem = entry.name.slice(0, -source.extension.length);
    const name = prefix + stem;
    if (token.test(stem) && !items.has(name)) items.set(name, { name, kind: "command" });
  }
}

/** Project entries win. A personal skill may be linked to a shared installation. */
export async function commands(cwd: string | null, provider: ChatSessionProvider, roots: AccountRoots) {
  const sources: Record<ChatSessionProvider, CommandSource> = {
    claude: {
      project: [".claude"], user: [roots.claudeDir],
      directory: "commands", extension: ".md", nested: "flat",
    },
    codex: {
      project: [".agents", ".codex"], user: [roots.agentsDir, roots.codexDir],
      directory: "prompts", extension: ".md", prefix: "prompts:",
    },
    antigravity: {
      project: [".agents", ".agent"], user: [join(roots.geminiDir, "config")],
      directory: "commands", extension: ".md",
    },
    gemini: {
      project: [".gemini", ".agents"], user: [roots.geminiDir, roots.agentsDir],
      directory: "commands", extension: ".toml", nested: "namespaced",
    },
  };
  if (!Object.hasOwn(sources, provider)) return [];
  const source = sources[provider];
  const byName = new Map<string, PromptSuggestion>();
  const isDirectory = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory();
  const locations = [
    ...(cwd ? source.project.map(dir => ({ root: join(cwd, dir), personal: false })) : []),
    ...source.user.map(root => ({ root, personal: true })),
  ];
  for (const { root, personal } of locations) {
    if (!personal && !await isDirectory(root)) continue;
    const folder = join(root, "skills");
    if (personal || await isDirectory(folder)) {
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
      const names = entries.filter(e => token.test(e.name) && !byName.has(e.name) &&
        (e.isDirectory() || (personal && e.isSymbolicLink())));
      for (let i = 0; i < names.length; i += 16) {
        const batch = await Promise.all(names.slice(i, i + 16).map(e => skill(folder, e.name).catch(() => null)));
        for (const item of batch) if (item) byName.set(item.name, item);
      }
    }
    const dir = join(root, source.directory);
    if (personal || await isDirectory(dir)) await addCommands(dir, source, byName);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const skip = new Set(["node_modules", "dist", "build", "coverage", "target", "vendor"]);

/** Search names only, below the session directory. Never follow a link into another project. */
export async function files(cwd: string, query: string): Promise<PromptSuggestion[]> {
  const base = await realpath(cwd).catch(() => null);
  if (!base) return [];
  const queue = [base];
  const items: PromptSuggestion[] = [];
  const needle = query.toLowerCase();
  let budget = 20_000;
  for (let i = 0; i < queue.length && i < 600 && budget > 0; i++) {
    const dir = await opendir(queue[i]!).catch(() => null);
    if (!dir) continue;
    for await (const entry of dir) {
      if (--budget <= 0) break;
      if (entry.name.startsWith(".") || /[\r\n]/.test(entry.name)) continue;
      const path = join(queue[i]!, entry.name);
      if (entry.isDirectory() && !skip.has(entry.name)) queue.push(path);
      if (!entry.isFile()) continue;
      const name = relative(base, path);
      if (name.toLowerCase().includes(needle)) items.push({ kind: "file", name });
      if (items.length >= 50) return items;
    }
  }
  return items;
}
