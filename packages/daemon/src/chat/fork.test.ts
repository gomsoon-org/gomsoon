import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { copyFolder, forkPreview, headAt } from "./fork.js";
import { runGit } from "../git/run-git.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "fork-"));
  dirs.push(dir);
  const source = join(dir, "source");
  await mkdir(source);
  await writeFile(join(source, "draft"), "original");
  return { dir, source };
}
it("isolates a plain or unborn folder, including hidden files but never Git metadata or links", async () => {
  const { dir, source } = await fixture();
  await writeFile(join(source, ".hidden"), "yes");
  await symlink(source, join(source, "link"));
  expect((await forkPreview(source)).kind).toBe("copy");
  await runGit(source, ["init", "-q"]);
  const plan = await forkPreview(source);
  expect(plan).toMatchObject({ kind: "copy", bytes: 11, excluded: 2 });
  const dest = await copyFolder(source, dir, plan);
  await writeFile(join(dest, "draft"), "edited");
  expect(await readFile(join(source, "draft"), "utf8")).toBe("original");
  expect(await readFile(join(dest, ".hidden"), "utf8")).toBe("yes");
  for (const name of ["link", ".git"])
    await expect(readFile(join(dest, name))).rejects.toMatchObject({ code: "ENOENT" });
});
it("prefers the recorded commit, falls back only to HEAD and rejects broken repositories", async () => {
  const { source } = await fixture();
  await runGit(source, ["init", "-q"]);
  for (const name of ["first", "second"]) {
    await runGit(source, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "--allow-empty",
      "-m",
      "test(fork): save " + name,
    ]);
  }
  const first = (await runGit(source, ["rev-parse", "HEAD~1"])).stdout.trim();
  expect(await forkPreview(source, first)).toMatchObject({ kind: "git", commit: first, fallback: false });
  expect(await forkPreview(source)).toMatchObject({
    kind: "git",
    commit: await headAt(source),
    fallback: true,
  });
  await writeFile(join(source, ".git", "HEAD"), "broken");
  await expect(forkPreview(source)).rejects.toThrow();
});

it("retains only the visible prefix before an intervening user instruction", async () => {
  const { forkHistory } = await import("./fork.js");
  const { ChatMessageSchema } = await import("@gomsoon/protocol");
  const timestamp = new Date().toISOString();
  const steer = ChatMessageSchema.parse({
    id: "steer",
    timestamp,
    role: "user",
    text: "stop",
    steerAt: { replyId: "reply", text: 4, tools: 0 },
  });
  const reply = ChatMessageSchema.parse({ id: "reply", timestamp, role: "assistant", text: "keepskip" });
  const copy = forkHistory([steer, reply], 0);
  expect(copy.map((m) => m.text)).toEqual(["keep", "stop"]);
  expect(copy[1]?.steerAt).toBeUndefined();
  expect(steer.steerAt).toBeDefined();
});

it("uses absolute offsets for several instructions within one reply", async () => {
  const { forkHistory } = await import("./fork.js");
  const { ChatMessageSchema } = await import("@gomsoon/protocol");
  const timestamp = new Date().toISOString();
  const steer = (id: string, text: number) => ChatMessageSchema.parse({
    id, timestamp, role: "user", text: id, steerAt: { replyId: "reply", text, tools: 0 },
  });
  const reply = ChatMessageSchema.parse({ id: "reply", timestamp, role: "assistant", text: "oldfirstlast" });
  const copy = forkHistory([steer("one",3),steer("two",8),reply],1);
  expect(copy.map(m=>m.text)).toEqual(["old","one","first","two"]);
});
