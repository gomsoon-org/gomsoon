import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimHome, socketPath } from "./home-lock.js";
import { startDaemon } from "./index.js";

const dirs: string[] = [];
const folder = async (prefix = "gs-lock-") => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("one daemon for each data folder", () => {
  it("is taken once until given up", async () => {
    const home = await folder();
    const release = await claimHome(home);
    expect(release).not.toBeNull();
    expect(await claimHome(home)).toBeNull();
    await release!();
    const again = await claimHome(home);
    expect(again).not.toBeNull();
    await again!();
  });

  it("has one holder when two ask at the same moment", async () => {
    for (let round = 0; round < 20; round += 1) {
      const home = await folder();
      const claims = await Promise.all([claimHome(home), claimHome(home)]);
      const held = claims.filter((release) => release !== null);
      expect(held).toHaveLength(1);
      await held[0]!();
    }
  });

  it("is taken over from a daemon that left its socket behind", async () => {
    const home = await folder();
    await writeFile(socketPath(home), "");
    const release = await claimHome(home);
    expect(release).not.toBeNull();
    await release!();
    await rm(socketPath(home), { force: true });
  });

  it("leaves a left-over socket to whoever is already replacing it", async () => {
    const home = await folder();
    await writeFile(socketPath(home), "");
    await writeFile(`${socketPath(home)}.taking`, "");
    expect(await claimHome(home)).toBeNull();
    expect(await claimHome(home)).toBeNull();
  });

  it("is not stuck behind a daemon that died while replacing it", async () => {
    const home = await folder();
    await writeFile(socketPath(home), "");
    await writeFile(`${socketPath(home)}.taking`, "");
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(`${socketPath(home)}.taking`, longAgo, longAgo);
    expect(await claimHome(home)).toBeNull();
    const release = await claimHome(home);
    expect(release).not.toBeNull();
    await release!();
  });

  it("works for a folder whose path is too long for a socket", async () => {
    const home = await folder(`gs-lock-${"x".repeat(100)}-`);
    expect(socketPath(home).startsWith("/tmp/")).toBe(true);
    const release = await claimHome(home);
    expect(await claimHome(home)).toBeNull();
    await release!();
  });
});

describe("a daemon that cannot start", () => {
  const start = async (home: string, port = 0) =>
    startDaemon({
      homeDir: home,
      autoDiscoverDefaultAccounts: false,
      accountRoots: { homeDir: join(home, "userhome") },
      scannerRoots: {
        claudeDir: join(home, "claude"),
        codexDir: join(home, "codex"),
        geminiDir: join(home, "gemini"),
      },
      config: { port },
      lockWaitMs: 50,
    });

  it("says so and gives the folder up when its port is taken", async () => {
    const blocker = createServer();
    await new Promise<void>((done) => blocker.listen(0, "127.0.0.1", done));
    const { port } = blocker.address() as AddressInfo;
    const home = await folder();

    await expect(start(home, port)).rejects.toThrow(`EADDRINUSE: address already in use 127.0.0.1:${port}`);
    const release = await claimHome(home);
    expect(release).not.toBeNull();
    await release!();
    blocker.close();
  });

  it.each(["config.json", "workspaces.json", "accounts.json"])(
    "names %s when it cannot be read",
    async (name) => {
      const home = await folder();
      await writeFile(join(home, name), "{ broken");
      await expect(start(home)).rejects.toThrow(join(home, name).split("/").at(-1)!);
    },
  );
});
