/**
 * Membership against the real journal on disk, the real sign-in module and the
 * real VM gateway. Only the VM and the provider CLI inside it are stand-ins.
 */
import { cp, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { cpSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { TeamResponseSchema, type Actor } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Egress } from "./egress.js";
import type { CliEvents, Guest } from "./guest.js";
import type { Identity } from "./identity.js";
import { openShares, openTeam, recordedShares, TeamError, transact, type TeamState } from "./journal.js";
import { login, providerSession, revokeLogin } from "./login.js";
import {
  actorFor, allowed, authorized, bindGuest, closeTeam, createShare, endShare, finishCleanup, leave, memberLogin, permits,
  removeMember, track,
} from "./roster.js";
import {
  approveInvite, cancelInvite, claimant, claimStatus, createInvite, enroll, rejectInvite,
} from "./enrollment.js";

const host = vi.hoisted(() => ({
  openGuest: undefined as unknown as () => Promise<unknown>,
  /** Sees each removal of a file; a promise it returns replaces the removal. */
  unlink: undefined as undefined | ((path: string) => Promise<void> | undefined),
  /** While set, asking about a file finds only its exact spelling, as a case-sensitive disk would. */
  caseSensitive: false,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const stat = async (path: string) => {
    if (host.caseSensitive && !(await real.readdir(dirname(path))).includes(basename(path))) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return real.stat(path);
  };
  return { ...real, stat, unlink: (path: string) => host.unlink?.(path) ?? real.unlink(path) };
});
vi.mock("./guest.js", () => ({
  openGuest: () => host.openGuest(),
  startCli: async (guest: { attach(events: CliEvents): unknown }, events: CliEvents) => guest.attach(events),
  guestEgress: (guest: { egress: Egress }) => guest.egress,
}));

/** A sign-in VM whose CLI accepts the sign-in at once. */
class FakeVm {
  readonly egress = new Egress(async () => {});
  closed = false;
  stuck = false;
  private events?: CliEvents;
  attach(events: CliEvents) {
    this.events = events;
    const emit = (message: object) => queueMicrotask(() => events.data(JSON.stringify(message) + "\n"));
    return {
      write: async (text: string) => {
        for (const row of text.trim().split("\n")) {
          const { id, method } = JSON.parse(row);
          if (id === undefined) continue;
          if (method === "account/login/start") {
            emit({ id, result: {
              type: "chatgptDeviceCode", loginId: "login-1",
              verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-12345",
            } });
            emit({ method: "account/login/completed", params: { loginId: "login-1", success: true } });
          } else {
            emit({ id, result: method === "account/read" ? { account: { type: "chatgpt" } } : {} });
          }
        }
      },
    };
  }
  async close() {
    if (this.stuck) throw new Error("Guest shutdown timed out");
    this.closed = true;
    this.egress.close();
    this.events?.end();
  }
}

let vms: FakeVm[] = [];
host.openGuest = async () => {
  const vm = new FakeVm();
  vms.push(vm);
  return vm;
};

/** While set, `jams` fails like something that will not stop. */
let jammed = false;
const jams = async () => {
  if (jammed) throw new Error("still running");
};

let gates: (() => void)[] = [];
/** Something to hold a save or a cancel on until the test, or its end, opens it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  gates.push(open);
  return { opened, open };
}

let home = "";
let homes: string[] = [];
const signIns: Identity[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "gomsoon-team-"));
  homes = [home];
  openTeam(home);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  host.unlink = undefined;
  host.caseSensitive = false;
  for (const open of gates.splice(0)) open();
  jammed = false;
  for (const vm of vms) vm.stuck = false;
  while (signIns.length) await revokeLogin(signIns.pop()!).catch(() => {});
  vms = [];
  await closeTeam();
  for (const folder of homes) await rm(folder, { recursive: true, force: true });
});

let count = 0;
async function shared(share = "share-" + ++count) {
  return createShare(share, { project: "project-1", device: "owner-device", name: "Owner" });
}

async function invited(owner: Actor, device = "device-a", name = "Sam") {
  const { invite, secret } = await createInvite(owner);
  const code = await enroll(owner.share, invite, device, name, secret);
  return { invite, secret, code, device };
}

async function joined(owner: Actor, device = "device-a", name = "Sam") {
  const { invite } = await invited(owner, device, name);
  await approveInvite(owner, invite, device);
  return (await actorFor(owner.share, device))!;
}

/** The daemon stops in good order and starts again. */
async function restart() {
  await closeTeam();
  openTeam(home);
}

/**
 * The daemon dies here: the next one finds a copy of the disk as it is now, and
 * nothing this one still holds in memory can reach it.
 */
async function crash() {
  const found = await mkdtemp(join(tmpdir(), "gomsoon-team-"));
  await copyDisk(join(home, "team"), join(found, "team"));
  await closeTeam().catch(() => {});
  // Whatever the dead daemon still holds can only land in an emptied folder.
  await rm(join(home, "team"), { recursive: true, force: true });
  await mkdir(join(home, "team"));
  homes.push(found);
  home = found;
  openTeam(home);
}

/**
 * Copies the folder while no write is under way. The writes of a share, those it
 * retries by itself included, take turns in one queue, so a copy made in a turn
 * of that queue has none beside it moving files away.
 */
async function copyDisk(from: string, into: string) {
  const copy = (wanted: (name: string) => boolean) => cpSync(from, into,
    { recursive: true, filter: (path) => path === from || wanted(basename(path)) });
  const loaded = openShares().map(({ share }) => share);
  const of = (share: string) => (name: string) => name.startsWith(share + ".");
  for (const share of loaded) {
    let copied = false;
    await transact(share, () => {
      copy(of(share));
      copied = true;
    }).catch((error: unknown) => {
      // The turn also saves what is unsaved, which a broken disk refuses; the copy is taken by then.
      if (!copied) throw error;
    });
  }
  // Nothing writes what belongs to no share in use.
  copy((name) => !loaded.some((share) => of(share)(name)));
}

const saved = (share: string) => join(home, "team", share + ".json");
const stored = (share: string) => transact(share, (state) => structuredClone(state));
const members = async (share: string) => (await stored(share)).members.map((m) => [m.device, m.state]);

/** Makes every later replacement of the saved file fail on the real disk, until undone. */
async function unwritable(share: string) {
  await rename(saved(share), saved(share) + ".aside");
  await mkdir(saved(share));
  return async () => {
    await rm(saved(share), { recursive: true });
    await rename(saved(share) + ".aside", saved(share));
  };
}

/** Replaces the disk sync of a file or of a folder. */
async function onSync(of: "file" | "folder" | "any", run: (real: () => Promise<void>) => Promise<void>) {
  const probe = await open(join(home, "probe"), "w");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const sync = prototype.sync;
  return vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
    const real = () => sync.call(this);
    return of === "any" || (await this.stat()).isDirectory() === (of === "folder") ? run(real) : real();
  });
}

const fail = async () => {
  throw Object.assign(new Error("EIO"), { code: "EIO" });
};

/** The three points at which saving can fail, each broken once or until undone. */
const faults = {
  "the new file cannot be synced": async () => {
    let left = 1;
    const spy = await onSync("file", (real) => (left-- > 0 ? fail() : real()));
    return async () => spy.mockRestore();
  },
  "the folder cannot be synced": async () => {
    let left = 1;
    const spy = await onSync("folder", (real) => (left-- > 0 ? fail() : real()));
    return async () => spy.mockRestore();
  },
  "the file cannot be replaced": unwritable,
};

/** Fails the nth disk sync from now, and every later one when `onward`. */
async function syncFails(nth: number, onward: boolean) {
  let seen = 0;
  const spy = await onSync("any", (real) => {
    seen++;
    return (onward ? seen >= nth : seen === nth) ? fail() : real();
  });
  return () => spy.mockRestore();
}

async function truncateFails() {
  const probe = await open(join(home, "probe"), "w");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  return vi.spyOn(prototype, "truncate").mockImplementation(fail);
}

/** The syncs a write needs before it counts, in order. */
const syncs = [
  [1, "the restrictive copy's contents"],
  [2, "the restrictive copy's name"],
  [3, "the record's contents"],
  [4, "the record's name"],
  [5, "the commit mark"],
] as const;

const day = 24 * 60 * 60 * 1000;
const issued = Date.UTC(2026, 0, 1);
function clock(at: number) {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
}

describe("allowed", () => {
  const actor: Actor = { share: "s", member: "m", role: "member", epoch: 1 };

  it("invalidates a prepared response", () => {
    expect(allowed(actor, 2, true)).toBe(false);
    expect(allowed(actor, 1, false)).toBe(false);
  });

  it("accepts only the current epoch of an active member", () => {
    expect(allowed(actor, 1, true)).toBe(true);
  });
});

describe("enrollment", () => {
  it("admits a claimant only after the owner approves the device that was shown", async () => {
    const owner = await shared();
    expect(owner).toEqual({ share: owner.share, member: owner.member, role: "owner", epoch: 1 });

    const made = await createInvite(owner);
    const code = await enroll(owner.share, made.invite, "device-a", "Sam", made.secret);
    expect(code).toMatch(/^\d{6}$/);
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    const pending = await claimStatus(owner.share, made.invite, "device-a", made.secret);
    expect(pending).toEqual({ state: "pending", code });
    const shown = await claimant(owner, made.invite);
    expect(shown).toEqual({ invite: made.invite, device: "device-a", name: "Sam", code });

    // What goes on the wire is what the protocol accepts.
    const envelope = { version: 1, share: owner.share, request: "r1" };
    for (const [type, body] of [["invite", made], ["claim", pending], ["claimant", shown]] as const) {
      expect(TeamResponseSchema.safeParse({ ...envelope, type, body }).success).toBe(true);
    }

    const member = await approveInvite(owner, made.invite, "device-a");
    expect(await actorFor(owner.share, "device-a")).toEqual({ share: owner.share, member, role: "member", epoch: 1 });
    expect(await claimStatus(owner.share, made.invite, "device-a", made.secret)).toEqual({ state: "approved", member });
  });

  it("gives each membership a return label of its own, which no answer carries", async () => {
    const owner = await shared();
    const first = await invited(owner, "device-a");
    const member = await approveInvite(owner, first.invite, "device-a");
    await joined(owner, "device-b");
    const labelled = async () => (await stored(owner.share)).members.map((m) => m.returnLabel);
    const [none, a, b] = await labelled();
    expect(none).toBeUndefined();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(b).not.toBe(a);
    // Not the public ID of anyone, and not the invite that travelled in a link.
    expect([member, first.invite, "device-a"]).not.toContain(a);
    expect(JSON.stringify(await claimStatus(owner.share, first.invite, "device-a", first.secret))).not.toContain(a);
    // A repeated approval changes nothing; joining again after a removal is another membership.
    await approveInvite(owner, first.invite, "device-a");
    expect((await labelled())[1]).toBe(a);
    await removeMember(owner, member);
    await joined(owner, "device-a");
    expect((await labelled()).at(-1)).not.toBe(a);
  });

  it("neither consumes a link nor tells anything without its secret", async () => {
    const owner = await shared();
    const { invite, secret } = await createInvite(owner);
    const wrong = "x".repeat(43);
    await expect(enroll(owner.share, invite, "device-b", "Sam", wrong)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(enroll(owner.share, "nothing", "device-b", "Sam", secret)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(enroll("unknown", invite, "device-b", "Sam", secret)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(claimStatus(owner.share, invite, "device-b", secret)).rejects.toMatchObject({ code: "not_allowed" });
    expect(await readdir(join(home, "team"))).toEqual([owner.share + ".json"]);

    expect(await enroll(owner.share, invite, "device-a", "Sam", secret)).toMatch(/^\d{6}$/);
  });

  it("keeps no invite secret on disk, in a file only its owner can read", async () => {
    const owner = await shared();
    const { secret } = await invited(owner);
    expect(await readFile(saved(owner.share), "utf8")).not.toContain(secret);
    expect((await stat(saved(owner.share))).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, "team"))).mode & 0o777).toBe(0o700);
    expect(await readdir(join(home, "team"))).toEqual([owner.share + ".json"]);
  });

  it("lets only one of two devices with the same name in, across restarts", async () => {
    const owner = await shared();
    const { invite, secret } = await createInvite(owner);
    const claims = await Promise.allSettled(["device-a", "device-b"].map((device) =>
      enroll(owner.share, invite, device, "Sam", secret)));
    expect(claims.map((c) => c.status)).toEqual(["fulfilled", "rejected"]);

    await restart();
    await expect(enroll(owner.share, invite, "device-b", "Sam", secret)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(approveInvite(owner, invite, "device-b")).rejects.toMatchObject({ code: "stale" });
    await Promise.all([approveInvite(owner, invite, "device-a"), approveInvite(owner, invite, "device-a")]);

    await restart();
    await expect(enroll(owner.share, invite, "device-b", "Sam", secret)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(approveInvite(owner, invite, "device-b")).rejects.toMatchObject({ code: "not_allowed" });
    expect(await actorFor(owner.share, "device-b")).toBeUndefined();
    expect(await members(owner.share)).toEqual([["owner-device", "active"], ["device-a", "active"]]);
  });

  it("answers a repeated claim alike just before the invite expires", async () => {
    clock(issued);
    const owner = await shared();
    const { invite, secret, code } = await invited(owner);
    clock(issued + day - 1);
    await restart();
    expect(await enroll(owner.share, invite, "device-a", "Another name", secret)).toBe(code);
    expect((await claimant(owner, invite)).name).toBe("Sam");
  });

  it("closes the invite for good when the same device retries at expiry", async () => {
    clock(issued);
    const owner = await shared();
    const made = await createInvite(owner);
    expect(made.expiresAt).toBe(new Date(issued + day).toISOString());
    await enroll(owner.share, made.invite, "device-a", "Sam", made.secret);
    clock(issued + day);
    await expect(enroll(owner.share, made.invite, "device-a", "Sam", made.secret))
      .rejects.toMatchObject({ code: "expired" });

    // A clock set back must not reopen what was found to be expired.
    clock(issued + 1);
    await restart();
    await expect(approveInvite(owner, made.invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
    expect(await claimStatus(owner.share, made.invite, "device-a", made.secret)).toEqual({ state: "closed" });
  });

  it.each(["approve", "claim status", "claimant", "reject"])(
    "stores the expiry that %s finds, and admits nobody",
    async (action) => {
      clock(issued);
      const owner = await shared();
      const { invite, secret } = await invited(owner);
      clock(issued + day);
      if (action === "approve") {
        await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "expired" });
      } else if (action === "claim status") {
        expect(await claimStatus(owner.share, invite, "device-a", secret)).toEqual({ state: "closed" });
      } else if (action === "claimant") {
        await expect(claimant(owner, invite)).rejects.toMatchObject({ code: "expired" });
      } else {
        await rejectInvite(owner, invite, "device-a");
      }
      clock(issued + 1);
      await restart();
      await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
      expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    },
  );

  it("stores the expiry of an unclaimed invite that a status request finds", async () => {
    clock(issued);
    const owner = await shared();
    const { invite, secret } = await createInvite(owner);
    clock(issued + day);
    await expect(claimStatus(owner.share, invite, "device-a", secret)).rejects.toMatchObject({ code: "not_allowed" });
    clock(issued + 1);
    await restart();
    await expect(enroll(owner.share, invite, "device-a", "Sam", secret)).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("approves nobody while the clock is behind the issue time", async () => {
    clock(issued);
    const owner = await shared();
    const { invite } = await invited(owner);
    clock(issued - 1);
    await expect(approveInvite(owner, invite, "device-a")).rejects.toThrow();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    await cancelInvite(owner, invite);
    clock(issued + 1);
    await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
  });

  it.each([
    ["cancelled", (owner: Actor, invite: string) => cancelInvite(owner, invite)],
    ["rejected", (owner: Actor, invite: string) => rejectInvite(owner, invite, "device-a")],
  ])("never revives a %s invite", async (_, close) => {
    const owner = await shared();
    const { invite, secret } = await invited(owner);
    await close(owner, invite);
    await restart();
    await expect(enroll(owner.share, invite, "device-a", "Sam", secret)).rejects.toThrow();
    await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
    expect(await claimStatus(owner.share, invite, "device-a", secret)).toEqual({ state: "closed" });
  });

  it("does not reject the claim of a device the owner was not shown", async () => {
    const owner = await shared();
    const { invite } = await invited(owner);
    await expect(rejectInvite(owner, invite, "device-b")).rejects.toMatchObject({ code: "stale" });
    await expect(approveInvite(owner, invite, "device-a")).resolves.toEqual(expect.any(String));
  });

  it("rejects a claim even while the clock is behind the issue time", async () => {
    clock(issued);
    const owner = await shared();
    const { invite, secret } = await invited(owner);
    clock(issued - 1);
    await rejectInvite(owner, invite, "device-a");
    expect((await stored(owner.share)).invites.map((i) => i.state)).toEqual(["closed"]);
    clock(issued + 1);
    expect(await claimStatus(owner.share, invite, "device-a", secret)).toEqual({ state: "closed" });
  });

  it("does not pretend to take back an invite that was used", async () => {
    const owner = await shared();
    const { invite } = await invited(owner);
    await approveInvite(owner, invite, "device-a");
    await expect(cancelInvite(owner, invite)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(rejectInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
    expect(await actorFor(owner.share, "device-a")).toBeDefined();
  });

  it("records no claim for a device the owner could not name", async () => {
    const owner = await shared();
    const { invite, secret } = await createInvite(owner);
    await expect(enroll(owner.share, invite, "a device", "Sam", secret)).rejects.toMatchObject({ code: "invalid" });
    await expect(enroll(owner.share, invite, "device-a", "Sam", secret)).resolves.toMatch(/^\d{6}$/);
  });

  it.each([
    ["cancellation", (owner: Actor, invite: string) => cancelInvite(owner, invite)],
    ["rejection", (owner: Actor, invite: string) => rejectInvite(owner, invite, "device-a")],
  ])("saves a %s that failed to save, when it is repeated", async (_, close) => {
    const owner = await shared();
    const { invite } = await invited(owner);
    const mend = await unwritable(owner.share);
    await expect(close(owner, invite)).rejects.toMatchObject({ code: "failed" });
    await mend();
    await close(owner, invite);
    await restart();
    await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("honours a cancellation that failed to save, before anyone repeats it", async () => {
    const owner = await shared();
    const { invite } = await invited(owner);
    const mend = await unwritable(owner.share);
    await expect(cancelInvite(owner, invite)).rejects.toMatchObject({ code: "failed" });
    await mend();
    await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("keeps one membership per device", async () => {
    const owner = await shared();
    const first = await invited(owner);
    const second = await invited(owner);
    await approveInvite(owner, first.invite, "device-a");
    await expect(approveInvite(owner, second.invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
    const third = await createInvite(owner);
    await expect(enroll(owner.share, third.invite, "device-a", "Sam", third.secret))
      .rejects.toMatchObject({ code: "not_allowed" });
    await expect(enroll(owner.share, third.invite, "owner-device", "Sam", third.secret))
      .rejects.toMatchObject({ code: "not_allowed" });
    // The link a member opened is still there for someone else.
    await expect(enroll(owner.share, third.invite, "device-b", "Sam", third.secret)).resolves.toMatch(/^\d{6}$/);
  });

  it("lets only the current owner decide", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const open = await invited(owner, "device-b");
    const other = await shared();
    for (const actor of [member, { ...member, role: "owner" as const }, { ...owner, epoch: 2 },
      { ...owner, member: member.member }, { ...other, share: owner.share }]) {
      await expect(createInvite(actor)).rejects.toMatchObject({ code: "not_allowed" });
      await expect(claimant(actor, open.invite)).rejects.toMatchObject({ code: "not_allowed" });
      await expect(approveInvite(actor, open.invite, "device-b")).rejects.toMatchObject({ code: "not_allowed" });
      await expect(rejectInvite(actor, open.invite, "device-b")).rejects.toMatchObject({ code: "not_allowed" });
      await expect(cancelInvite(actor, open.invite)).rejects.toMatchObject({ code: "not_allowed" });
      await expect(removeMember(actor, member.member)).rejects.toMatchObject({ code: "not_allowed" });
      await expect(endShare(actor)).rejects.toMatchObject({ code: "not_allowed" });
    }
    await expect(removeMember(owner, owner.member)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(leave(owner)).rejects.toMatchObject({ code: "not_allowed" });
    expect(authorized(member)).toBe(true);
  });

  it.each(Object.entries(faults))("admits nobody when %s during approval", async (_, broken) => {
    const owner = await shared();
    const { invite, secret, code } = await invited(owner);
    const mend = await broken(owner.share);
    await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ code: "failed" });
    expect(authorized(owner)).toBe(true);
    await mend();
    await restart();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    expect(await claimStatus(owner.share, invite, "device-a", secret)).toEqual({ state: "pending", code });
    await approveInvite(owner, invite, "device-a");
    expect(await actorFor(owner.share, "device-a")).toBeDefined();
  });
});

describe("removal", () => {
  it("stops output, activities and reconnection at once and for good", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const other = await joined(owner, "device-b");
    const sent: string[] = [];
    const send = (who: Actor, chunk: string) => {
      if (authorized(who)) sent.push(chunk);
    };
    const cancelled: string[] = [];
    track(member, () => void cancelled.push("run"));
    track(member, async () => void cancelled.push("download"));
    track(member, () => void cancelled.push("finished"))();
    track(other, () => void cancelled.push("other"));

    send(member, "before");
    await removeMember(owner, member.member);
    send(member, "after");
    send(other, "other");

    expect(sent).toEqual(["before", "other"]);
    expect(cancelled).toEqual(["run", "download"]);
    expect(() => track(member, () => {})).toThrow();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    await restart();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    expect(authorized(member)).toBe(false);
    expect(await actorFor(owner.share, "device-b")).toEqual(other);
  });

  it("tells a removed member nothing but that their request is closed", async () => {
    const owner = await shared();
    const { invite, secret } = await invited(owner);
    const member = await approveInvite(owner, invite, "device-a");
    await removeMember(owner, member);
    expect(await claimStatus(owner.share, invite, "device-a", secret)).toEqual({ state: "closed" });
    await expect(enroll(owner.share, invite, "device-a", "Sam", secret)).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("gives an actor no standing in another share's record", async () => {
    const owner = await shared();
    const other = await shared();
    const record = await stored(owner.share);
    expect(permits(record, owner)).toBe(true);
    expect(permits(record, { ...owner, share: other.share })).toBe(false);
  });

  it("closes an invite the removed device still had waiting", async () => {
    const owner = await shared();
    const spare = await invited(owner);
    const member = await joined(owner);
    await removeMember(owner, member.member);
    await expect(approveInvite(owner, spare.invite, "device-a")).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("admits a removed device again only as a new member", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await removeMember(owner, member.member);
    const again = await joined(owner);
    expect(again.member).not.toBe(member.member);
    expect(authorized(member)).toBe(false);
  });

  it("is ordered with other writes of the share", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const publish = (run: string) => transact(owner.share, (state: TeamState) => {
      if (!permits(state, member)) return false;
      state.completed.push(run);
      return true;
    });
    const results = await Promise.all([publish("before"), removeMember(owner, member.member), publish("after")]);
    expect(results).toEqual([true, undefined, false]);
    await restart();
    expect((await stored(owner.share)).completed).toEqual(["before"]);
  });

  it("refuses the member while the removal is still being saved", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const held = gate();
    const saving = gate();
    await onSync("file", async (real) => {
      saving.open();
      await held.opened;
      await real();
    });
    const removal = removeMember(owner, member.member);
    await saving.opened;
    expect(authorized(member)).toBe(false);
    expect(() => track(member, () => {})).toThrow();
    held.open();
    await removal;
  });

  it.each(Object.entries(faults))("keeps the member out when %s during removal", async (_, broken) => {
    const owner = await shared();
    const member = await joined(owner);
    const cancel = vi.fn();
    track(member, cancel);
    const mend = await broken(owner.share);

    await expect(removeMember(owner, member.member)).rejects.toMatchObject({ code: "failed" });
    expect(authorized(member)).toBe(false);
    expect(cancel).toHaveBeenCalled();
    expect(authorized(owner)).toBe(true);

    await mend();
    await removeMember(owner, member.member);
    await restart();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("saves an unsaved removal along with the next write", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const mend = await unwritable(owner.share);
    await expect(removeMember(owner, member.member)).rejects.toThrow();
    await expect(createInvite(owner)).rejects.toMatchObject({ code: "failed" });
    await mend();
    await createInvite(owner);
    await restart();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("remembers a cleanup that failed and runs it again on retry", async () => {
    const owner = await shared();
    const member = await joined(owner);
    let failures = 1;
    const cancel = vi.fn(async () => {
      if (failures-- > 0) throw new Error("still running");
    });
    track(member, cancel);

    await expect(removeMember(owner, member.member)).rejects.toMatchObject({ code: "unavailable" });
    expect(authorized(member)).toBe(false);
    const pending = async () => (await stored(owner.share)).members.find((m) => m.id === member.member)!.cleanup;
    expect(await pending()).toBe(true);

    await removeMember(owner, member.member);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await pending()).toBe(false);
  });

  it("lets a member leave, and repeat that", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const cancel = vi.fn();
    track(member, cancel);
    await leave(member);
    await leave(member);
    await expect(leave({ ...member, epoch: member.epoch + 1 })).rejects.toMatchObject({ code: "not_allowed" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(authorized(member)).toBe(false);
    await restart();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    expect(await members(owner.share)).toEqual([["owner-device", "active"], ["device-a", "left"]]);
  });

  async function signIn(actor: Actor) {
    const who = { share: actor.share, member: actor.member, provider: "codex" };
    signIns.push(who);
    expect(await login(who)).toBe("ready");
    return { who, vm: vms.at(-1)! };
  }

  it("signs the removed member out of their provider, and nobody else", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const other = await joined(owner, "device-b");
    const gone = await signIn(member);
    const kept = await signIn(other);

    await removeMember(owner, member.member);

    expect(providerSession(gone.who)).toBeUndefined();
    expect(gone.vm.closed).toBe(true);
    expect(providerSession(kept.who)).toBeDefined();
    expect(kept.vm.closed).toBe(false);
  });

  it("opens no sign-in VM for someone whose access is gone", async () => {
    const owner = await shared();
    const member = await joined(owner);
    signIns.push({ share: owner.share, member: member.member, provider: "codex" });
    expect(await memberLogin(member, "codex")).toBe("ready");
    await removeMember(owner, member.member);
    await expect(async () => memberLogin(member, "codex")).rejects.toMatchObject({ code: "not_allowed" });
    expect(vms).toHaveLength(1);
  });

  it("reports a sign-in it could not remove until a retry removes it", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const { who, vm } = await signIn(member);
    vm.stuck = true;

    await expect(removeMember(owner, member.member)).rejects.toMatchObject({ code: "unavailable" });
    expect(providerSession(who)).toBeUndefined();
    expect(authorized(member)).toBe(false);

    vm.stuck = false;
    await removeMember(owner, member.member);
    expect(vm.closed).toBe(true);
  });
});

describe("end of sharing", () => {
  const project = () => ({ egress: new Egress(async () => {}) });

  it("ends every access, sign-in, activity and network binding", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const open = await createInvite(owner);
    const waiting = await invited(owner, "device-b");
    const cancelled: string[] = [];
    track(owner, () => void cancelled.push("owner"));
    track(member, () => void cancelled.push("member"));
    const bound = project();
    expect(await bindGuest(member, bound as unknown as Guest)).toEqual(expect.any(Function));
    expect(bound.egress.projectShare()).toBe(owner.share);
    const signedIn = [];
    for (const actor of [owner, member]) {
      const who = { share: owner.share, member: actor.member, provider: "codex" };
      signIns.push(who);
      await login(who);
      signedIn.push(who);
    }

    await endShare(owner);

    expect([authorized(owner), authorized(member)]).toEqual([false, false]);
    expect(cancelled.sort()).toEqual(["member", "owner"]);
    expect(bound.egress.projectShare()).toBeUndefined();
    expect(signedIn.map(providerSession)).toEqual([undefined, undefined]);
    expect(vms.map((vm) => vm.closed)).toEqual([true, true]);
    const late = project();
    await expect(async () => bindGuest(member, late as unknown as Guest)).rejects.toThrow();
    expect(late.egress.projectShare()).toBeUndefined();
    bound.egress.close();

    await restart();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    expect(await actorFor(owner.share, "owner-device")).toBeUndefined();
    await expect(enroll(owner.share, open.invite, "device-c", "Sam", open.secret)).rejects.toThrow();
    await expect(approveInvite(owner, waiting.invite, "device-b")).rejects.toMatchObject({ code: "not_allowed" });
    await expect(createInvite(owner)).rejects.toMatchObject({ code: "not_allowed" });
    expect(await claimStatus(owner.share, waiting.invite, "device-b", waiting.secret)).toEqual({ state: "closed" });
    // The record stays, and no epoch brings anyone back.
    const record = await stored(owner.share);
    expect(record.ended).toBe(true);
    expect(permits(record, { ...owner, epoch: record.members[0]!.epoch })).toBe(false);
    for (const actor of [member, { ...owner, role: "member" as const }]) {
      await expect(endShare(actor)).rejects.toMatchObject({ code: "not_allowed" });
    }
    await endShare(owner);
  });

  it("needs a new approval to share the project again", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await endShare(owner);
    await expect(shared(owner.share)).rejects.toMatchObject({ code: "not_allowed" });
    const next = await shared();
    expect(await actorFor(next.share, "device-a")).toBeUndefined();
    expect(authorized({ ...member, share: next.share })).toBe(false);
  });

  it.each(Object.entries(faults))("stays ended when %s", async (_, broken) => {
    const owner = await shared();
    const member = await joined(owner);
    const mend = await broken(owner.share);
    await expect(endShare(owner)).rejects.toMatchObject({ code: "failed" });
    expect([authorized(owner), authorized(member)]).toEqual([false, false]);
    await mend();
    await endShare(owner);
    await restart();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });
});

describe("a write that fails part way", () => {
  describe.each([["that sync alone", false], ["that sync and every later one", true]])("%s", (_, onward) => {
    it.each(syncs)("admits nobody, now or after a restart, at sync %i: %s", async (nth) => {
      const owner = await shared();
      const { invite, secret, code } = await invited(owner);
      const mend = await syncFails(nth, onward);
      // Only a mark that was written, and could not be taken back for sure, leaves a doubt.
      await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({
        code: "failed", outcome: nth === 5 && onward ? "indeterminate" : "failed",
      });
      await crash();
      mend();
      expect(await actorFor(owner.share, "device-a")).toBeUndefined();
      expect(await claimStatus(owner.share, invite, "device-a", secret)).toEqual({ state: "pending", code });
    });
  });

  it("ends a write with the sync of its commit mark, and syncs nothing after it", async () => {
    const owner = await shared();
    const { invite } = await invited(owner);
    const probe = await open(join(home, "probe"), "w");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const sync = prototype.sync;
    const synced: string[] = [];
    vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
      synced.push((await this.stat()).isDirectory() ? "folder" : "file");
      await sync.call(this);
    });
    await approveInvite(owner, invite, "device-a");
    expect(synced).toEqual(["file", "folder", "file", "folder", "file"]);
  });

  const pendingStays = (path: string) => (path.endsWith(".pending") ? fail() : undefined);

  it("keeps what it acknowledged when the pending record cannot be removed", async () => {
    const owner = await shared();
    const { invite } = await invited(owner);
    host.unlink = pendingStays;
    await approveInvite(owner, invite, "device-a");
    expect(await readdir(join(home, "team"))).toContain(owner.share + ".pending");
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeDefined();
    await expect(shared(owner.share)).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("keeps what it acknowledged when a power cut brings the pending record back", async () => {
    const owner = await shared();
    let removed = "";
    host.unlink = (path) => {
      if (path.endsWith(".pending")) removed = readFileSync(path, "utf8");
      return undefined;
    };
    const bringBack = () => writeFile(join(home, "team", owner.share + ".pending"), removed);

    const member = await joined(owner);
    await bringBack();
    await crash();
    expect(await actorFor(owner.share, "device-a")).toEqual(member);

    await removeMember(owner, member.member);
    await bringBack();
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it.each([["cut short", "\ncomm"], ["left as zeros", "\0".repeat(11)]])(
    "reads a pending record whose commit mark was %s as not committed",
    async (_, torn) => {
      const owner = await shared();
      const { invite } = await invited(owner);
      let marked = "";
      host.unlink = (path) => {
        if (path.endsWith(".pending")) marked = readFileSync(path, "utf8");
        return undefined;
      };
      await approveInvite(owner, invite, "device-a");
      // What a power cut during the mark's sync can leave: the mark never counted.
      await writeFile(join(home, "team", owner.share + ".pending"), marked.split("\n")[0] + torn);
      await crash();
      expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    },
  );

  it.each([["failed", false], ["indeterminate", true]] as const)(
    "takes a commit back without its new record when the mark cannot be cut: %s",
    async (outcome, onward) => {
      const owner = await shared();
      const { invite, secret, code } = await invited(owner);
      const cut = await truncateFails();
      const mend = await syncFails(5, onward);
      await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({ outcome });
      await crash();
      cut.mockRestore();
      mend();
      // Cleanup after a restart finds shares this way.
      expect(await recordedShares()).toEqual([owner.share]);
      expect(await actorFor(owner.share, "device-a")).toBeUndefined();
      expect(await claimStatus(owner.share, invite, "device-a", secret)).toEqual({ state: "pending", code });
    },
  );

  /** The commit mark is written, not synced, and cannot be taken back in any way. */
  async function uncertainApproval() {
    const owner = await shared();
    const { invite } = await invited(owner);
    const cut = await truncateFails();
    host.unlink = fail;
    const unsync = await syncFails(5, true);
    // The same approval twice, the second queued before the first has run.
    const results = await Promise.allSettled([
      approveInvite(owner, invite, "device-a"), approveInvite(owner, invite, "device-a"),
    ]);
    const doubt = { code: "failed", outcome: "indeterminate", survivesRestart: false };
    const refused = { status: "rejected", reason: doubt };
    expect(results).toMatchObject([refused, refused]);
    const mend = () => {
      cut.mockRestore();
      unsync();
      host.unlink = undefined;
    };
    return { owner, invite, doubt, mend };
  }

  it("may admit an indeterminate approval in a daemon that starts before the disk recovers", async () => {
    const { owner, mend } = await uncertainApproval();
    // The disk is copied as it was left, before anything could tidy it.
    await crash();
    mend();
    // So neither caller could have been told that it failed.
    expect(await actorFor(owner.share, "device-a")).toBeDefined();
  });

  it("calls a repeat failed once what was in doubt is replaced on disk", async () => {
    const { owner, invite, mend } = await uncertainApproval();
    mend();
    // The restrictive copy is saved, then the disk breaks again.
    await syncFails(3, true);
    await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject({
      outcome: "failed", survivesRestart: true,
    });
    await crash();
    vi.restoreAllMocks();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("withdraws an indeterminate approval for good once the disk works again", async () => {
    const { owner, mend } = await uncertainApproval();
    mend();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("keeps an indeterminate approval out through a close and reopen", async () => {
    const { owner, invite, doubt, mend } = await uncertainApproval();
    await expect(closeTeam()).rejects.toMatchObject(doubt);
    await expect(closeTeam()).rejects.toMatchObject(doubt);
    openTeam(home);
    // Still in doubt: the share cannot be loaded to say otherwise.
    await expect(approveInvite(owner, invite, "device-a")).rejects.toMatchObject(doubt);
    mend();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("leaves a share nobody can use when the daemon dies while creating it", async () => {
    const found = await mkdtemp(join(tmpdir(), "gomsoon-team-"));
    homes.push(found);
    let seen = 0;
    // The fourth sync is of the new record's contents, before it replaces anything.
    const spy = await onSync("any", async (real) => {
      if (++seen === 4) await cp(join(home, "team"), join(found, "team"), { recursive: true });
      await real();
    });
    await shared("cut");
    spy.mockRestore();
    await closeTeam();
    home = found;
    openTeam(home);
    await expect(shared("cut")).rejects.toMatchObject({ code: "not_allowed" });
    expect(await actorFor("cut", "owner-device")).toBeUndefined();
    expect((await stored("cut")).ended).toBe(true);
  });

  const losses = {
    removal: (owner: Actor, member: Actor) => removeMember(owner, member.member),
    leaving: (_: Actor, member: Actor) => leave(member),
    "end of sharing": (owner: Actor) => endShare(owner),
  };

  describe.each(Object.entries(losses))("during a %s", (_, lose) => {
    it.each(syncs)("stays refused, and says whether a restart is covered, at sync %i: %s", async (nth) => {
      const owner = await shared();
      const member = await joined(owner);
      const mend = await syncFails(nth, true);
      // Only once the restrictive copy is wholly on disk is a restart sure to honour the loss.
      await expect(lose(owner, member)).rejects.toMatchObject({
        code: "failed", outcome: nth === 5 ? "indeterminate" : "failed", survivesRestart: nth > 2,
      });
      expect(authorized(member)).toBe(false);
      await crash();
      mend();
      // At the first sync nothing at all reached the disk, and nothing can be promised.
      expect(!!(await actorFor(owner.share, "device-a"))).toBe(nth === 1);
    });
  });

  it("takes the disk of a dying daemon between writes, never in the middle of one", async () => {
    const owner = await shared();
    const { invite } = await invited(owner);
    let release = () => {};
    const paused = new Promise<void>((resolve) => (release = resolve));
    let seen = 0;
    // The third sync of this write is of the new record, before it is in place.
    await onSync("any", async (real) => {
      if (++seen === 3) await paused;
      await real();
    });
    const approving = approveInvite(owner, invite, "device-a").catch(() => {});
    await vi.waitFor(() => expect(seen).toBe(3));
    const dying = crash();
    // Long enough for a copy that does not wait to have been taken.
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await Promise.all([approving, dying]);
    expect(await actorFor(owner.share, "device-a")).toBeDefined();
  });

  it("saves an unwritten removal by itself once the disk works again", async () => {
    const owner = await shared();
    const member = await joined(owner);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const mend = await syncFails(1, true);
    await expect(removeMember(owner, member.member)).rejects.toMatchObject({ survivesRestart: false });
    // The first retry finds the disk still broken.
    await vi.advanceTimersByTimeAsync(1_000);
    mend();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(saved(owner.share), "utf8")).members[1].state).toBe("removed");
    });
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("keeps an unwritten removal through a close and reopen, and says so", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const mend = await syncFails(1, true);
    await expect(removeMember(owner, member.member)).rejects.toThrow();
    await expect(closeTeam()).rejects.toMatchObject({ code: "failed", outcome: "failed", survivesRestart: false });
    mend();
    openTeam(home);
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("keeps failing to close until an unwritten removal is saved", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const mend = await syncFails(1, true);
    await expect(removeMember(owner, member.member)).rejects.toThrow();
    const unsaved = { code: "failed", outcome: "failed", survivesRestart: false };
    await expect(closeTeam()).rejects.toMatchObject(unsaved);
    await expect(closeTeam()).rejects.toMatchObject(unsaved);
    mend();
    await closeTeam();
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  /** A's removal is left unsaved by a failed close, then the disk works again. */
  async function unsavedRemoval() {
    const owner = await shared();
    const a = await joined(owner);
    const b = await joined(owner, "device-b", "Kim");
    const mend = await syncFails(1, true);
    await expect(removeMember(owner, a.member)).rejects.toThrow();
    await expect(closeTeam()).rejects.toThrow();
    mend();
    return { owner, b };
  }

  it.each([
    ["a symbolic link to the home", (alias: string) => symlink(home, alias)],
    ["a home whose team folder links to this one", async (alias: string) => {
      await mkdir(alias);
      await symlink(join(home, "team"), join(alias, "team"));
    }],
  ])("keeps both removals when reopening is tried through %s", async (_, link) => {
    const { owner, b } = await unsavedRemoval();
    const alias = home + "-alias";
    await link(alias);
    homes.push(alias);
    let refused = false;
    try {
      openTeam(alias);
    } catch {
      refused = true;
      openTeam(home);
    }
    await removeMember(owner, b.member);
    // Whatever was still unsaved is written here.
    await closeTeam();
    await crash();
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
    expect(await actorFor(owner.share, "device-b")).toBeUndefined();
    expect(refused).toBe(true);
  });

  it("opens no other path while the home with unsaved records cannot be found", async () => {
    const { owner } = await unsavedRemoval();
    const moved = home + "-moved";
    await rename(home, moved);
    try {
      expect(() => openTeam(moved)).toThrow();
    } finally {
      await rename(moved, home);
    }
    openTeam(home);
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("serves nothing from a share it cannot recover after a restart", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await unwritable(owner.share);
    await expect(removeMember(owner, member.member)).rejects.toMatchObject({ survivesRestart: true });
    await crash();
    await expect(actorFor(owner.share, "owner-device")).rejects.toMatchObject({ code: "failed" });
    expect(authorized(owner)).toBe(false);
    // The disk is put right.
    await rm(saved(owner.share), { recursive: true });
    await rename(saved(owner.share) + ".aside", saved(owner.share));
    expect(await actorFor(owner.share, "owner-device")).toEqual(owner);
    expect(await actorFor(owner.share, "device-a")).toBeUndefined();
  });

  it("reports the save that failed rather than the cleanup that did too", async () => {
    const owner = await shared();
    const member = await joined(owner);
    jammed = true;
    track(member, jams);
    const mend = await unwritable(owner.share);
    await expect(removeMember(owner, member.member)).rejects.toMatchObject({ code: "failed", survivesRestart: true });
    await mend();
  });
});

describe("cleanup", () => {
  async function signedIn(actor: Actor) {
    const who = { share: actor.share, member: actor.member, provider: "codex" };
    signIns.push(who);
    expect(await memberLogin(actor, "codex")).toBe("ready");
    return { who, vm: vms.at(-1)! };
  }
  const flags = async (share: string) => (await stored(share)).members.map((m) => m.cleanup);

  it("finishes what was left after sharing ended and the team was reopened", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const { vm } = await signedIn(member);
    vm.stuck = true;
    await expect(endShare(owner)).rejects.toMatchObject({ code: "unavailable" });
    await expect(closeTeam()).rejects.toMatchObject({ code: "unavailable" });
    openTeam(home);
    expect(await actorFor(owner.share, "owner-device")).toBeUndefined();
    await expect(finishCleanup(owner.share)).rejects.toMatchObject({ code: "unavailable" });
    expect(await flags(owner.share)).toEqual([true, true]);

    vm.stuck = false;
    await finishCleanup();
    expect(vm.closed).toBe(true);
    expect(await flags(owner.share)).toEqual([false, false]);
  });

  it("clears what a daemon that died had left to clean up", async () => {
    const owner = await shared();
    const member = await joined(owner);
    jammed = true;
    track(member, jams);
    await expect(removeMember(owner, member.member)).rejects.toThrow();
    const other = await shared();
    track(other, jams);
    await expect(endShare(other)).rejects.toThrow();
    await crash();
    // Nothing that was running outlives the daemon.
    jammed = false;
    expect(await flags(other.share)).toEqual([true]);
    await finishCleanup();
    expect(await flags(owner.share)).toEqual([false, false]);
    expect(await flags(other.share)).toEqual([false]);
  });

  it("runs one cancel for removals that overlap", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const held = gate();
    const cancel = vi.fn(() => held.opened);
    track(member, cancel);
    const both = Promise.all([removeMember(owner, member.member), removeMember(owner, member.member)]);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
    await stored(owner.share);
    held.open();
    await both;
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  const vm = () => ({ egress: new Egress(async () => {}), close: vi.fn() });

  it("cuts the network of a removed member's project VM at once, and leaves the VM", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const other = await joined(owner, "device-b");
    const gone = vm();
    const kept = vm();
    await bindGuest(member, gone as unknown as Guest);
    await bindGuest(other, kept as unknown as Guest);
    const held = gate();
    const saving = gate();
    await onSync("file", async (real) => {
      saving.open();
      await held.opened;
      await real();
    });

    const removal = removeMember(owner, member.member);
    await saving.opened;
    expect(gone.egress.projectShare()).toBeUndefined();
    expect(kept.egress.projectShare()).toBe(owner.share);
    held.open();
    await removal;
    // Its files are for the run's own cancellation to collect.
    expect(gone.close).not.toHaveBeenCalled();
    kept.egress.close();
  });

  it("registers nothing for a VM that belongs to another share", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const elsewhere = vm();
    elsewhere.egress.bind("another-share");
    await expect(bindGuest(member, elsewhere as unknown as Guest)).rejects.toThrow();
    const cut = vi.spyOn(elsewhere.egress, "end");
    await removeMember(owner, member.member);
    expect(cut).not.toHaveBeenCalled();
    elsewhere.egress.close();
  });

  it("leaves a closed VM alone", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const done = vm();
    const forget = await bindGuest(member, done as unknown as Guest);
    forget();
    await removeMember(owner, member.member);
    expect(done.egress.projectShare()).toBe(owner.share);
    done.egress.close();
  });

  it("blocks everything new before it waits for anything", async () => {
    const owner = await shared();
    const late = vm();
    const closing = closeTeam();
    expect(authorized(owner)).toBe(false);
    expect(() => track(owner, () => {})).toThrow();
    expect(() => openTeam(home)).toThrow();
    await expect(bindGuest(owner, late as unknown as Guest)).rejects.toThrow();
    await expect(memberLogin(owner, "codex")).rejects.toThrow();
    await expect(actorFor(owner.share, "owner-device")).rejects.toMatchObject({ code: "unavailable" });
    await expect(shared()).rejects.toMatchObject({ code: "unavailable" });
    await closing;
    expect(late.egress.projectShare()).toBeUndefined();
    expect(vms).toHaveLength(0);
  });

  it("retires sign-ins and network access when the team closes", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const sessions = [await signedIn(owner), await signedIn(member)];
    const tracked = vm();
    await bindGuest(member, tracked as unknown as Guest);
    // Bound without this module, as the sign-in VMs are.
    const direct = vm();
    direct.egress.bind(owner.share);

    await closeTeam();

    expect(sessions.map((s) => providerSession(s.who))).toEqual([undefined, undefined]);
    expect(sessions.map((s) => s.vm.closed)).toEqual([true, true]);
    expect([tracked.egress.projectShare(), direct.egress.projectShare()]).toEqual([undefined, undefined]);
  });

  it("reports what would not close, and tries it again", async () => {
    const owner = await shared();
    const { vm: stuck } = await signedIn(owner);
    stuck.stuck = true;
    let broken = true;
    const cancel = vi.fn(async () => {
      if (broken) throw new Error("still running");
    });
    track(owner, cancel);

    await expect(closeTeam()).rejects.toMatchObject({ code: "unavailable" });
    stuck.stuck = false;
    broken = false;
    await closeTeam();

    expect(stuck.closed).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(2);
    await closeTeam();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});

describe("journal", () => {
  it("can still cancel creation just before writing the commit mark", async () => {
    const beforeCommit = () => {
      const draft = JSON.parse(readFileSync(join(home, "team", "pending-share.json"), "utf8"));
      expect(draft.ended).toBe(false);
      expect(openShares()).toEqual([]);
      throw new TeamError("interrupted");
    };
    await expect(createShare("pending-share", { project: "p", device: "host", name: "Owner" }, beforeCommit))
      .rejects.toMatchObject({ code: "interrupted" });
    expect(await recordedShares()).toEqual([]);
    await restart();
    expect(await actorFor("pending-share", "host")).toBeUndefined();
  });

  it("never creates a share by reading it", async () => {
    await shared();
    expect(await actorFor("unknown", "device-a")).toBeUndefined();
    await expect(transact("unknown", () => 1)).rejects.toMatchObject({ code: "not_found" });
    await expect(transact("../escape", () => 1)).rejects.toMatchObject({ code: "not_found" });
    expect((await readdir(join(home, "team"))).length).toBe(1);
  });

  it.each([["ignores", false], ["tells apart", true]])(
    "refuses a share ID that exists, however it is capitalised, on a disk that %s case",
    async (_, caseSensitive) => {
      host.caseSensitive = caseSensitive;
      const results = await Promise.allSettled([shared("Same"), shared("same"), shared("Same")]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "rejected"]);
      expect(await actorFor("same", "owner-device")).toBeUndefined();
      await restart();
      expect(await actorFor("same", "owner-device")).toBeUndefined();
      await expect(shared("SAME")).rejects.toMatchObject({ code: "not_allowed" });
      expect(await actorFor("Same", "owner-device")).toBeDefined();
    },
  );

  it.each([".json", ".pending"])("takes a share ID as used when only its %s file is there", async (ending) => {
    host.caseSensitive = true;
    await shared("first");
    await writeFile(join(home, "team", "Same" + ending), "{}");
    await expect(shared("sAME")).rejects.toMatchObject({ code: "not_allowed" });
  });

  it.each([
    ["the new record cannot be synced", "file"],
    ["the record's name cannot be synced", "folder"],
  ] as const)("creates nothing when %s", async (_, of) => {
    // Fails only once the record itself is being written.
    const spy = await onSync(of, async (real) => {
      const writing = (await readdir(join(home, "team"))).some((name) => name.startsWith("new.json"));
      return writing ? fail() : real();
    });
    await expect(shared("new")).rejects.toMatchObject({ code: "failed" });
    spy.mockRestore();
    expect(await readdir(join(home, "team"))).toEqual([]);
    expect(await actorFor("new", "owner-device")).toBeUndefined();
    await expect(shared("new")).resolves.toBeDefined();
  });

  it.each([["failed", false], ["indeterminate", true]] as const)(
    "creates nothing when a new share's commit mark cannot be synced: %s",
    async (outcome, onward) => {
      // The home folder is synced first, so the mark is the sixth sync.
      const mend = await syncFails(6, onward);
      await expect(shared("new")).rejects.toMatchObject({ code: "failed", outcome });
      mend();
      expect(await readdir(join(home, "team"))).toEqual([]);
    },
  );

  it("changes nothing when an update throws", async () => {
    const owner = await shared();
    await expect(transact(owner.share, (state) => {
      state.completed.push("half");
      throw new Error("no");
    })).rejects.toThrow("no");
    expect((await stored(owner.share)).completed).toEqual([]);
  });

  it("does not let a caller reach the stored state after its turn", async () => {
    const owner = await shared();
    const held = await transact(owner.share, (state) => state);
    held.members.length = 0;
    held.ended = true;
    expect(authorized(owner)).toBe(true);
  });

  it("runs concurrent updates one at a time", async () => {
    const owner = await shared();
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      transact(owner.share, (state) => void state.completed.push("run-" + i))));
    await restart();
    expect((await stored(owner.share)).completed).toHaveLength(20);
  });

  it("refuses a damaged record", async () => {
    const owner = await shared();
    await closeTeam();
    await writeFile(saved(owner.share), "{\"version\":1");
    openTeam(home);
    await expect(actorFor(owner.share, "owner-device")).rejects.toMatchObject({ code: "failed" });
    expect(authorized(owner)).toBe(false);
  });

  it("refuses everything once closed, and stops what was running", async () => {
    const owner = await shared();
    const cancel = vi.fn();
    track(owner, cancel);
    await closeTeam();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(authorized(owner)).toBe(false);
    await expect(actorFor(owner.share, "owner-device")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("uses the daemon's home folder, or GOMSOON_HOME without one", async () => {
    await closeTeam();
    const fromEnv = join(home, "from-env");
    const explicit = join(home, "explicit");
    vi.stubEnv("GOMSOON_HOME", fromEnv);
    openTeam();
    await shared("one");
    expect(await readdir(join(fromEnv, "team"))).toEqual(["one.json"]);
    expect(() => openTeam(explicit)).toThrow();
    await closeTeam();
    openTeam(explicit);
    await shared("two");
    expect(await readdir(join(explicit, "team"))).toEqual(["two.json"]);
  });
});
