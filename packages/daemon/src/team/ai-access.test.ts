/**
 * The owner's permission for a member to use the host's AI, against the real
 * journal, membership and commands. The host's model list and the stopping of
 * jobs are stand-ins.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamResponseSchema, type Actor, type TeamProviderCatalog, type TeamResponse } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canRunAI, permitsAI } from "./roster.js";
import { forgetTeamRequests, perform, teamRequest } from "./commands.js";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { openTeam, transact } from "./journal.js";
import { closeTeam, actorFor, createShare, endShare, leave, removeMember } from "./roster.js";

const host = vi.hoisted(() => ({
  catalogs: vi.fn(async (_share: string): Promise<TeamProviderCatalog[]> => []),
  stop: vi.fn(async (_share: string, _member: string): Promise<void> => {}),
}));
vi.mock("./host-ai.js", () => ({ hostCatalogs: host.catalogs }));
vi.mock("./turns.js", async (original) => ({
  ...await original<typeof import("./turns.js")>(), stopMemberAI: host.stop,
}));

const catalog: TeamProviderCatalog = {
  provider: "codex", enabled: true, available: true, binaryPath: null, models: [],
  discoveredAt: "2026-01-02T03:04:05.000Z", accessModes: ["ask"],
};

let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "gomsoon-ai-"));
  openTeam(home);
  host.catalogs.mockReset().mockResolvedValue([catalog]);
  host.stop.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  forgetTeamRequests();
  await closeTeam();
  await rm(home, { recursive: true, force: true });
});

let count = 0;
const shared = () =>
  createShare("ai-share-" + ++count, { project: "project-1", device: "owner-device", name: "Owner" });

async function joined(owner: Actor, device = "device-a", name = "Sam") {
  const { invite, secret } = await createInvite(owner);
  await enroll(owner.share, invite, device, name, secret);
  await approveInvite(owner, invite, device);
  return (await actorFor(owner.share, device))!;
}

/** One `aiAccess` request as a connection of `actor` makes it. */
async function ask(actor: Actor, body: object, request: string = randomUUID()) {
  const answers: TeamResponse[] = [];
  const message = { version: 1, share: actor.share, request, action: "aiAccess", body };
  await perform(actor, teamRequest(actor, message), {
    event: () => {}, answer: (answer) => void answers.push(TeamResponseSchema.parse(answer)),
  });
  expect(answers).toHaveLength(1);
  return answers[0]!;
}
const allow = (owner: Actor, member: Actor, request?: string) =>
  ask(owner, { member: member.member, allowed: true }, request);
const forbid = (owner: Actor, member: Actor, request?: string) =>
  ask(owner, { member: member.member, allowed: false }, request);
const stored = (share: string) => transact(share, (state) => structuredClone(state));

describe("permission to use the host's AI", () => {
  it("is the owner's from the start, and not a member's on a record that says nothing", async () => {
    const owner = await shared();
    const member = await joined(owner);
    expect((await stored(owner.share)).members[1]).not.toHaveProperty("aiAccess");

    expect(canRunAI(owner)).toBe(true);
    expect(canRunAI(member)).toBe(false);
    expect(permitsAI(await stored(owner.share), member)).toBe(false);
    expect(await ask(member, {})).toMatchObject({
      type: "aiAccess", body: { member: member.member, allowed: false, catalogs: [] },
    });
    expect(host.catalogs).not.toHaveBeenCalled();
    expect(await ask(owner, {})).toMatchObject({ body: { allowed: true, catalogs: [catalog] } });
  });

  it("keeps readers from changing project state, including after withdrawal", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const requests = [
      { action: "createTree", body: { from: "ws-1", name: "Draft" } },
      { action: "archive", body: { tree: "ws-1", chat: "chat-1" } },
      { action: "restore", body: { tree: "ws-1", chat: "chat-1" } },
      { action: "cancel", body: { run: "run-1" } },
    ].map(item => ({ version: 1, share: member.share, request: randomUUID(), ...item }));
    for (const request of requests) expect(() => teamRequest(member, request)).toThrow("not_allowed");
    await allow(owner, member);
    for (const request of requests) expect(teamRequest(member, request)).toEqual(request);
    await forbid(owner, member);
    for (const request of requests) expect(() => teamRequest(member, request)).toThrow("not_allowed");
  });

  it("is given by the owner alone, and to members alone", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const other = await joined(owner, "device-b", "Kim");

    for (const body of [
      { member: member.member, allowed: true }, { member: other.member, allowed: false },
      { member: other.member }, { member: member.member },
    ]) {
      await expect(ask(member, body)).rejects.toMatchObject({ code: "not_allowed" });
    }
    await expect(forbid(owner, owner)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(ask(owner, { member: "nobody", allowed: true })).rejects.toMatchObject({ code: "not_found" });
    expect(canRunAI(owner)).toBe(true);
    expect(canRunAI(member)).toBe(false);
    expect(host.stop).not.toHaveBeenCalled();

    expect(await allow(owner, member)).toMatchObject({ body: { member: member.member, allowed: true, catalogs: [] } });
    expect(await ask(owner, { member: member.member })).toMatchObject({ body: { allowed: true, catalogs: [] } });
    expect(canRunAI(member)).toBe(true);
    expect(canRunAI(other)).toBe(false);
    // The models are for the member's own reading alone.
    expect(host.catalogs).not.toHaveBeenCalled();
    // Membership is what it was.
    expect(await actorFor(owner.share, "device-a")).toEqual(member);
  });

  it("does not count for an actor that is not the member as they are now", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member);
    expect(canRunAI({ ...member, epoch: member.epoch + 1 })).toBe(false);
    expect(canRunAI({ ...member, role: "owner" })).toBe(false);
    expect(canRunAI({ ...member, share: "another-share" })).toBe(false);
  });

  it("is read anew each time, also under a request ID that was used before", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const read = () => ask(member, {}, "read-1");

    expect(await read()).toMatchObject({ body: { allowed: false, catalogs: [] } });
    await allow(owner, member);
    expect(await read()).toMatchObject({ body: { allowed: true, catalogs: [catalog] } });
    expect(host.catalogs).toHaveBeenLastCalledWith(owner.share);
    await forbid(owner, member);
    expect(await read()).toMatchObject({ body: { allowed: false, catalogs: [] } });
  });

  it("sends no models when it is taken back while they are being listed", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member);
    host.catalogs.mockImplementationOnce(async () => {
      await forbid(owner, member);
      return [catalog];
    });
    expect(await ask(member, {})).toMatchObject({ body: { allowed: false, catalogs: [] } });
  });

  it("stops what is running only once the withdrawal is saved", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member);
    let seen: { may: boolean; saved: unknown } | undefined;
    host.stop.mockImplementationOnce(async () => {
      const text = await readFile(join(home, "team", owner.share + ".json"), "utf8");
      // A turn of the record's own queue, which a stop from inside a change could never get.
      const members = (await stored(owner.share)).members;
      seen = { may: canRunAI(member), saved: JSON.parse(text).members[1].aiAccess };
      expect(members).toHaveLength(2);
    });

    expect(await forbid(owner, member)).toMatchObject({ body: { allowed: false } });
    expect(host.stop).toHaveBeenCalledExactlyOnceWith(owner.share, member.member);
    expect(seen).toEqual({ may: false, saved: false });
  });

  it("asks again to stop what a first try could not", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member);
    host.stop.mockRejectedValueOnce(new Error("still running"));

    await expect(forbid(owner, member, "off-1")).rejects.toMatchObject({ code: "unavailable" });
    expect(canRunAI(member)).toBe(false);
    expect(await forbid(owner, member, "off-1")).toMatchObject({ body: { allowed: false } });
    expect(host.stop).toHaveBeenCalledTimes(2);
  });

  it("is not given back by a repeat of the grant, also after a restart", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member, "on-1");
    await forbid(owner, member);

    expect(await allow(owner, member, "on-1")).toMatchObject({ body: { allowed: false } });
    expect(canRunAI(member)).toBe(false);

    forgetTeamRequests();
    await closeTeam();
    openTeam(home);
    const again = (await actorFor(owner.share, "owner-device"))!;
    expect(await allow(again, member, "on-1")).toMatchObject({ body: { allowed: false } });
    expect(canRunAI(member)).toBe(false);
    await expect(forbid(again, member, "on-1")).rejects.toMatchObject({ code: "invalid" });
  });

  it("is not given by a grant that a withdrawal overtook", async () => {
    const owner = await shared();
    const member = await joined(owner);
    const given = allow(owner, member, "on-1");
    const taken = forbid(owner, member);

    await expect(given).rejects.toMatchObject({ code: "stale" });
    await taken;
    expect(canRunAI(member)).toBe(false);
    await expect(allow(owner, member, "on-1")).rejects.toMatchObject({ code: "stale" });
    // Asked anew, it is a new decision.
    expect(await allow(owner, member)).toMatchObject({ body: { allowed: true } });
  });

  it("is taken back at once, and jobs are stopped, although it cannot be saved", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member);
    const file = join(home, "team", owner.share + ".json");
    await rename(file, file + ".aside");
    await mkdir(file);

    await expect(forbid(owner, member, "off-1")).rejects.toMatchObject({ code: "failed" });
    expect(canRunAI(member)).toBe(false);
    expect(host.stop).toHaveBeenCalledWith(owner.share, member.member);

    await rm(file, { recursive: true });
    await rename(file + ".aside", file);
    await forbid(owner, member, "off-1");
    forgetTeamRequests();
    await closeTeam();
    openTeam(home);
    await actorFor(owner.share, "owner-device");
    expect(canRunAI(member)).toBe(false);
  });

  it("ends for everyone when sharing ends", async () => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member);
    await endShare(owner);

    expect([canRunAI(owner), canRunAI(member)]).toEqual([false, false]);
    expect((await stored(owner.share)).members[1]).toMatchObject({ aiAccess: false });
    await expect(ask(owner, {})).rejects.toMatchObject({ code: "not_allowed" });
  });

  it.each([
    ["removed", (owner: Actor, member: Actor) => removeMember(owner, member.member)],
    ["gone", (_: Actor, member: Actor) => leave(member)],
  ])("ends for a member who is %s, and a new membership starts without it", async (_, lose) => {
    const owner = await shared();
    const member = await joined(owner);
    await allow(owner, member, "on-1");
    await lose(owner, member);

    expect(canRunAI(member)).toBe(false);
    expect((await stored(owner.share)).members[1]).toMatchObject({ aiAccess: false });
    await expect(allow(owner, member)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(ask(member, {})).rejects.toMatchObject({ code: "not_allowed" });
    expect(await ask(owner, { member: member.member })).toMatchObject({ body: { allowed: false } });

    const again = await joined(owner);
    expect(again.member).not.toBe(member.member);
    expect(await allow(owner, member, "on-1")).toMatchObject({ body: { allowed: false } });
    expect(canRunAI(again)).toBe(false);
  });
});
