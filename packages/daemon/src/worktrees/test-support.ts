/** Real repositories in temporary folders for the worktree tests. */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const TEST_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** Sets the git identity for the code under test too, which inherits the process environment. */
export function useTestGitConfig(): () => void {
  const previous = Object.fromEntries(Object.keys(TEST_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, TEST_ENV);
  return () => {
    clearSandboxTemplates();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function write(folder: string, file: string, content: string): void {
  mkdirSync(dirname(join(folder, file)), { recursive: true });
  writeFileSync(join(folder, file), content);
}

export function commit(folder: string, file: string, content: string, message = `add ${file}`): void {
  write(folder, file, content);
  git(folder, "add", "-f", "--", file);
  git(folder, "commit", "-qm", message);
}

/**
 * Puts a `git` first on PATH that runs `then` (shell) when its arguments contain `when`, and is
 * the real git otherwise. Returns the undo.
 */
export function shimGit(folder: string, when: string, then: string): () => void {
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = join(folder, "shim");
  mkdirSync(bin, { recursive: true });
  const script = `#!/bin/sh\ncase "$*" in\n  *"${when}"*) ${then} ;;\nesac\nexec "${real}" "$@"\n`;
  writeFileSync(join(bin, "git"), script, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  return () => {
    process.env.PATH = previous;
  };
}

export interface Sandbox {
  dir: string;
  /** The clone people work in, on `main`, pushed to `remote`. */
  repo: string;
  remote: string;
  /** Where managed worktrees go. */
  root: string;
  remove(): void;
}

interface SandboxTemplate {
  dir: string;
  remote: string;
}

const sandboxTemplates = new Map<boolean, SandboxTemplate>();
let cleanupRegistered = false;

function clearSandboxTemplates(): void {
  for (const entry of sandboxTemplates.values()) {
    rmSync(entry.dir, { recursive: true, force: true });
  }
  sandboxTemplates.clear();
}

function getSandboxTemplate(withRemote: boolean): SandboxTemplate {
  const cached = sandboxTemplates.get(withRemote);
  if (cached) return cached;

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gomsoon-worktrees-template-")));
  const repo = join(dir, "shop");
  const remote = join(dir, "shop.git");
  const env = { ...process.env, ...TEST_ENV };
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  mkdirSync(repo);
  runGit(repo, "init", "-q", "-b", "main");
  write(repo, ".gitignore", "node_modules/\n.env\n");
  runGit(repo, "add", "-f", "--", ".gitignore");
  runGit(repo, "commit", "-qm", "add .gitignore");
  write(repo, "cart.ts", "export const total = 0;\n");
  runGit(repo, "add", "-f", "--", "cart.ts");
  runGit(repo, "commit", "-qm", "add cart.ts");
  if (withRemote) {
    runGit(dir, "init", "-q", "--bare", "-b", "main", remote);
    runGit(repo, "remote", "add", "origin", remote);
    runGit(repo, "push", "-qu", "origin", "main");
    runGit(repo, "remote", "set-head", "origin", "main");
  }

  const template = { dir, remote };
  sandboxTemplates.set(withRemote, template);
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once("exit", clearSandboxTemplates);
  }
  return template;
}

export function makeSandbox(options: { remote?: boolean } = {}): Sandbox {
  const withRemote = options.remote !== false;
  const template = getSandboxTemplate(withRemote);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gomsoon-worktrees-")));
  cpSync(template.dir, dir, { recursive: true });
  const repo = join(dir, "shop");
  const remote = join(dir, "shop.git");
  if (withRemote) {
    const configPath = join(repo, ".git", "config");
    writeFileSync(configPath, readFileSync(configPath, "utf8").replaceAll(template.remote, remote));
  }
  return {
    dir,
    repo,
    remote,
    root: join(dir, "worktrees"),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
