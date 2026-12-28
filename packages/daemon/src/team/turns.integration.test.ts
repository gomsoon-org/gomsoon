/**
 * A member is removed while their run has work only in a real VM. Opt in with
 * GOMSOON_TEST_GUEST=1 after a desktop build. The provider is a stand-in: no
 * account or provider is used. The VM image is downloaded from its publishers.
 */
import { setRunAccess } from "./ai-fixture.test-support.js";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { configureGuestRuntime, guestEgress, type Guest } from "./guest.js";
import { actorFor, authorized, removeMember } from "./roster.js";
import { createSharing, type Sharing } from "./share.js";
import { accept, collected } from "./turns.js";

const NOW = "2026-01-01T00:00:00.000Z";

describe.runIf(process.env.GOMSOON_TEST_GUEST === "1")("removing a member whose run is in a real VM", () => {
  let root: string;
  let sharing: Sharing | undefined;
  /** Lets the stand-in turn end, also when the test has failed before it got there. */
  let release = () => {};
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "team-turns-vm-")));
    const desktop = fileURLToPath(new URL("../../../desktop", import.meta.url));
    // The overlay comes from the sources, so no earlier build of it is trusted.
    const { bootArchive } = await import(new URL("../../../desktop/scripts/boot-archive.mjs", import.meta.url).href);
    const resources = join(root, "resources");
    await mkdir(resources);
    await copyFile(join(desktop, "dist/native/team/TeamGuest"), join(resources, "TeamGuest"));
    for (const name of ["image-manifest.json", "build-image.sh"]) {
      await copyFile(join(desktop, "native/team", name), join(resources, name));
    }
    await writeFile(join(resources, "boot.cpio"), bootArchive());
    const unreachable = () => { throw new Error("No route"); };
    configureGuestRuntime({
      resources, cache: join(root, "cache"), packaged: false,
      network: { lookup: async () => [], connect: unreachable, secure: unreachable },
    });
  });
  afterAll(async () => {
    release();
    await sharing?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("cuts its network first and still keeps what it had written", async () => {
    const home = join(root, "home");
    const repo = join(root, "repo");
    await mkdir(home);
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src/app.ts"), "one\n");

    let wrote = (_: { guest: Guest; code: number }) => {};
    const written = new Promise<{ guest: Guest; code: number }>((resolve) => { wrote = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    sharing = createSharing({
      homeDir: home,
      workspaces: {
        allWorkspaces: () => [{ id: "ws-1", name: "repo", cwd: repo, createdAt: NOW, updatedAt: NOW }],
        settled: async () => {},
      },
      chats: {
        list: () => [], read: async () => null, isBusy: () => false, isArchived: () => false,
        waitForIdle: async () => {}, activeTurn: () => null, setArchived: async () => true,
      },
      automations: async () => [],
      setups: () => [],
      runtime: {
        // Writes a marker in the run's VM and then stays, as a turn that is still going.
        providers: {
          codex: async function* (guest) {
            wrote({ guest, code: await guest.exec(["sh", "-c", "echo partial > marker"]) });
            await released;
            yield "late";
          },
        },
      },
    });
    await sharing.open();
    const preview = await sharing.preview("ws-1");
    const share = await sharing.startShare("ws-1", preview.preview);
    const owner = (await actorFor(share, "host"))!;
    const link = await createInvite(owner);
    await enroll(share, link.invite, "device-b", "Sam", link.secret);
    await approveInvite(owner, link.invite, "device-b");
    const member = await setRunAccess(owner, (await actorFor(share, "device-b"))!);

    const run = await accept(member, {
      version: 1, share, request: "req-1", action: "send",
      body: { tree: "ws-1", chat: null, provider: "codex", text: "Leave a marker", mode: "auto" },
    });
    const { guest, code } = await written;
    expect(code).toBe(0);
    expect(guestEgress(guest).projectShare()).toBe(share);

    const removing = removeMember(owner, member.member);
    // The VM is still there, with no network any more, when its work is collected.
    await expect.poll(() => guestEgress(guest).projectShare()).toBeUndefined();
    release();
    await removing;
    expect(authorized(member)).toBe(false);

    const kept = (await collected(share, run))!;
    expect(kept.run).toMatchObject({ state: "cancelled", held: "requester_removed" });
    expect(await readFile(join(kept.result, "marker"), "utf8")).toBe("partial\n");
    expect(await readFile(join(kept.result, "src/app.ts"), "utf8")).toBe("one\n");
    expect(await readFile(join(repo, "src/app.ts"), "utf8")).toBe("one\n");
    // The run's VM has been powered off.
    expect(() => guestEgress(guest)).toThrow();
  }, 600_000);
});
