/**
 * Worktrees brought into random states, then removed without a confirmation. The judge reads
 * the files and commits itself rather than asking the code under test what could be lost.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorktree } from "./create.js";
import { holdsWork } from "./inspect.js";
import { removeWorktree } from "./remove.js";
import { git, makeSandbox, useTestGitConfig, write, type Sandbox } from "./test-support.js";

const SEEDS = Number(process.env["WORKTREE_SEEDS"] ?? 40);
let restoreEnv: () => void;
beforeAll(() => {
  restoreEnv = useTestGitConfig();
});
afterAll(() => restoreEnv());

function rngOf(seed: number) {
  let state = (seed * 2654435761) >>> 0 || 1;
  return (bound: number) => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % bound;
  };
}

type Step = (folder: string, sandbox: Sandbox, n: number) => void;
const tryGit = (folder: string, ...args: string[]) => {
  try {
    git(folder, ...args);
  } catch {
    // A step that does not apply to the state reached so far is simply skipped.
  }
};

const STEPS: Record<string, Step> = {
  edit: (folder, _s, n) => write(folder, "cart.ts", `edit ${n}\n`),
  add: (folder, _s, n) => write(folder, `notes/${n}.md`, `note ${n}\n`),
  ignored: (folder, _s, n) => write(folder, ".env", `KEY=${n}\n`),
  ignoredFolder: (folder, _s, n) => write(folder, "node_modules/x.js", `${n}\n`),
  delete: (folder) => rmSync(join(folder, "cart.ts"), { force: true }),
  stage: (folder) => tryGit(folder, "add", "-A"),
  commit: (folder, _s, n) => {
    tryGit(folder, "add", "-A");
    tryGit(folder, "commit", "-qm", `work ${n}`);
  },
  push: (folder) => tryGit(folder, "push", "-q", "origin", "HEAD:refs/heads/topic"),
  squash: (folder, sandbox) => {
    tryGit(folder, "push", "-q", "-f", "origin", "HEAD:refs/heads/topic");
    tryGit(sandbox.repo, "fetch", "-q");
    tryGit(sandbox.repo, "merge", "-q", "--squash", "origin/topic");
    tryGit(sandbox.repo, "commit", "-qm", "squashed");
    tryGit(sandbox.repo, "push", "-q", "origin", "main");
    tryGit(sandbox.repo, "push", "-q", "origin", "--delete", "topic");
    tryGit(sandbox.repo, "fetch", "-q", "--prune");
  },
  detach: (folder) => tryGit(folder, "checkout", "-q", "--detach"),
  overlook: (folder, _s, n) => {
    tryGit(folder, "update-index", "--assume-unchanged", "cart.ts");
    write(folder, "cart.ts", `overlooked ${n}\n`);
  },
  stash: (folder) => tryGit(folder, "stash", "push", "-qu"),
  link: (folder, sandbox, n) => symlinkSync(sandbox.repo, join(folder, `link-${n}`)),
  // A submodule nobody checked out, with something written where it belongs.
  unpopulated: (folder, _s, n) => {
    tryGit(folder, "update-index", "--add", "--cacheinfo", `160000,${headOf(folder)},lib`);
    write(folder, `lib/${n}.txt`, `in lib ${n}\n`);
  },
  // Commits that only the worktree's reflog remembers afterwards.
  wander: (folder, _s, n) => {
    tryGit(folder, "checkout", "-q", "--detach");
    write(folder, `wander-${n}.md`, `${n}\n`);
    tryGit(folder, "add", `wander-${n}.md`);
    tryGit(folder, "commit", "-qm", `wander ${n}`);
  },
  back: (folder) => tryGit(folder, "checkout", "-q", "topic"),
  // A branch with no commit yet, where git cannot say what HEAD stood on before.
  orphan: (folder, _s, n) => tryGit(folder, "switch", "-q", "--orphan", `fresh-${n}`),
};

/** Empty on a branch with no commit yet. */
function headOf(folder: string): string {
  try {
    return git(folder, "rev-parse", "--verify", "--quiet", "HEAD").trim();
  } catch {
    return "";
  }
}

/** Every file in the folder and what it holds; links by where they point, never followed. */
function filesIn(root: string, folder = ""): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of readdirSync(join(root, folder))) {
    if (!folder && name === ".git") continue;
    const relative = folder ? `${folder}/${name}` : name;
    const info = lstatSync(join(root, relative));
    if (info.isDirectory()) for (const [k, v] of filesIn(root, relative)) files.set(k, v);
    else if (info.isSymbolicLink()) files.set(relative, `-> ${readlinkSync(join(root, relative))}`);
    else files.set(relative, readFileSync(join(root, relative), "utf8"));
  }
  return files;
}

function committed(repo: string, revision: string, file: string): string | null {
  try {
    return execFileSync("git", ["show", `${revision}:${file}`], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

describe("removeWorktree on random states", () => {
  it(
    `loses no file and no commit without being told to (${SEEDS} seeds)`,
    async () => {
      const names = Object.keys(STEPS);
      const outcomes = { removed: 0, refused: 0 };
      for (let seed = 1; seed <= SEEDS; seed++) {
        const rng = rngOf(seed);
        const sandbox = makeSandbox();
        try {
          const made = await createWorktree({
            cwd: sandbox.repo,
            root: sandbox.root,
            branch: { kind: "new", name: "topic" },
            ownerId: "owner",
          });
          const done: string[] = [];
          const stood = new Set<string>();
          for (let n = rng(5); n > 0; n--) {
            const name = names[rng(names.length)]!;
            done.push(name);
            STEPS[name]!(made.path, sandbox, n);
            stood.add(headOf(made.path));
          }
          const why = `seed ${seed}: ${done.join(", ")}`;
          const before = filesIn(made.path);
          const head = headOf(made.path);
          const local = head && git(made.path, "rev-list", "HEAD", "--not", "--remotes").trim();
          const touched = head && git(made.path, "diff", "--name-only", made.baseCommit!, "HEAD").trim();

          const result = await removeWorktree(made, { mayDiscard: (found) => !holdsWork(found) }).catch(() => null);

          if (!result?.removed) {
            outcomes.refused++;
            expect(filesIn(made.path), why).toEqual(before);
            continue;
          }
          outcomes.removed++;
          expect(existsSync(made.path), why).toBe(false);
          // Every file that was there is in the commit the worktree stood on.
          for (const [file, content] of before) {
            if (file === ".env" || file.startsWith("node_modules/")) continue;
            const kept = committed(sandbox.repo, head, file);
            expect(content.startsWith("-> ") ? `-> ${kept}` : kept, `${why}: ${file}`).toBe(content);
          }
          // Some ref still holds every commit the worktree ever stood on.
          const held = new Set(git(sandbox.repo, "rev-list", "--all").split("\n"));
          for (const commit of [head, ...stood].filter(Boolean)) expect(held, `${why}: ${commit}`).toContain(commit);
          // Commits on no remote only go quietly when the remote already has what they changed.
          if (local) {
            for (const file of touched.split("\n").filter(Boolean)) {
              expect(committed(sandbox.repo, "origin/main", file), `${why}: ${file}`).toBe(
                committed(sandbox.repo, head, file),
              );
            }
          }
          expect(existsSync(join(sandbox.repo, "cart.ts")), why).toBe(true);
        } finally {
          sandbox.remove();
        }
      }
      // Both answers must have happened, or the property says nothing.
      expect(outcomes.removed).toBeGreaterThan(SEEDS / 20);
      expect(outcomes.refused).toBeGreaterThan(SEEDS / 20);
      if (process.env["WORKTREE_SEEDS"]) console.log(outcomes);
    },
    600_000,
  );
});
