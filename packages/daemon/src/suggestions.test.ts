import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { resolveAccountRoots } from "./accounts/isolation.js";
import { commands, files } from "./suggestions.js";

it("lists linked personal skills even at home and never reads a linked project skill outside the repo", async () => {
  const home = await mkdtemp(join(tmpdir(), "prompt-sources-"));
  try {
    const roots = resolveAccountRoots({ homeDir: home });
    const skillDir = join(home, "library");
    const repo = join(home, "repo");
    await mkdir(skillDir);
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: Local\n---\n");
    await mkdir(join(home, ".claude/skills"), { recursive: true });
    await symlink(skillDir, join(home, ".claude/skills/personal"));
    await mkdir(join(repo, ".claude/skills"), { recursive: true });
    await symlink(skillDir, join(repo, ".claude/skills/outside"));
    await mkdir(join(repo, ".claude/commands/git"), { recursive: true });
    await writeFile(join(repo, ".claude/commands/git/commit.md"), "not for the client");
    await symlink(skillDir, join(repo, "external"));
    expect((await commands(home, "claude", roots)).map(i => i.name)).toEqual(["personal"]);
    expect((await commands(repo, "claude", roots)).map(i => i.name)).toEqual(["commit", "personal"]);
    expect((await commands(null, "claude", roots)).map(i => i.name)).toEqual(["personal"]);
    expect(await files(repo, "SKILL")).toEqual([]);
    expect(await files(join(home, "missing-folder"), "SKILL")).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
