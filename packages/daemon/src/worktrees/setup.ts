/**
 * The commands a repository asks to have run in a worktree (`gomsoon.json`). They come from
 * the repository, so none runs until the user has allowed that exact list for it.
 */
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RepositoryConfigSchema } from "@gomsoon/protocol";
import { parseJsonFile } from "../json-file.js";
import { readRepositoryFile } from "./repository-file.js";

export const CONFIG_FILE = "gomsoon.json";

// A malformed teardown must not suppress setup, or vice versa.
const worktree = RepositoryConfigSchema.shape.worktree.unwrap();
const phaseConfig = {
  setup: RepositoryConfigSchema.extend({ worktree: worktree.pick({ setup: true }).optional() }),
  teardown: RepositoryConfigSchema.extend({ worktree: worktree.pick({ teardown: true }).optional() }),
};

export interface CommandList {
  commands: string[];
  hash: string;
}

/** Null when the folder asks for nothing. Throws when the file cannot be understood. */
export async function readCommands(
  folder: string,
  phase: "setup" | "teardown" = "setup",
): Promise<CommandList | null | undefined> {
  const text = await readRepositoryFile(folder, CONFIG_FILE);
  // Undefined means there is no file here, so another folder's may be used.
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file.
    throw new Error(`${CONFIG_FILE} is not valid JSON`);
  }
  const parsed = phaseConfig[phase].safeParse(value);
  if (!parsed.success) {
    throw new Error(`worktree.${phase} must be a command or a list of up to 20 commands`);
  }
  const config: typeof worktree._output | undefined = parsed.data.worktree;
  const list = config?.[phase];
  const commands = typeof list === "string" ? [list] : (list ?? []);
  if (commands.length === 0) return null;
  return { commands, hash: commandHash(commands) };
}

export function commandHash(commands: string[]): string {
  // All of it: the list comes from the repository, so a shortened hash could be matched.
  return createHash("sha256").update(JSON.stringify(commands)).digest("hex");
}

/** Which lists the user has allowed, by repository. */
export class CommandApprovals {
  private readonly path: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(homeDir: string, phase: "setup" | "teardown" = "setup") {
    this.path = join(homeDir, `worktree-${phase}.json`);
  }

  private async read(): Promise<Record<string, string[]>> {
    const text = await readFile(this.path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "{}";
      throw error;
    });
    const saved = parseJsonFile(text, this.path) as object | null;
    // Only a list allows anything; whatever else is there asks again.
    return Object.fromEntries(
      Object.entries(saved ?? {}).filter((entry): entry is [string, string[]] =>
        Array.isArray(entry[1]),
      ),
    );
  }

  async has(repository: string, hash: string): Promise<boolean> {
    return (await this.read())[repository]?.includes(hash) ?? false;
  }

  allow(repository: string, hash: string): Promise<void> {
    const next = this.queue.then(async () => {
      const all = await this.read();
      all[repository] = [...new Set([...(all[repository] ?? []), hash])].slice(-20);
      await writeFile(`${this.path}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
    });
    this.queue = next.catch(() => {});
    return next;
  }
}

/** One script that stops at the first command that fails and shows each as it runs. */
export function setupScript(commands: string[]): string {
  return ["set -ex", ...commands].join("\n");
}
