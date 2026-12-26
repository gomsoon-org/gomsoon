import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dispatch, serveMember } from "./channel.js";
import { maySend } from "./download.js";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { openTeam } from "./journal.js";
import { actorFor, closeTeam, createShare, removeMember } from "./roster.js";

describe("download permission", () => {
  it("stops transmission after removal or replacement", () => {
    expect(maySend(false, true)).toBe(false);
    expect(maySend(true, false)).toBe(false);
    expect(maySend(true, true)).toBe(true);
  });
});

describe("team commands", () => {
  let home = "";
  let owner: Actor;
  let member: Actor;
  const share = "share-1";
  const message = (action: string, body: object, to = share) =>
    ({ version: 1, share: to, request: "request-1", action, body });
  const place = { tree: "tree-1", chat: "chat-1" };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "gomsoon-channel-"));
    openTeam(home);
    owner = await createShare(share, { project: "project-1", device: "host", name: "Owner" });
    const invite = await createInvite(owner);
    await enroll(share, invite.invite, "device-b", "Sam", invite.secret);
    await approveInvite(owner, invite.invite, "device-b");
    member = (await actorFor(share, "device-b"))!;
  });
  afterEach(async () => {
    await closeTeam();
    await rm(home, { recursive: true, force: true });
  });

  it("refuses what is not in the team contract, or names another share", async () => {
    for (const wrong of [
      undefined, "send", message("shell", { command: "ls" }),
      { ...message("leave", {}), role: "owner" }, message("leave", { actor: owner }),
    ]) {
      await expect(dispatch(member, wrong)).rejects.toMatchObject({ code: "invalid" });
    }
    await expect(dispatch(member, message("leave", {}, "share-2"))).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("keeps the owner's commands, and claiming, from a member", async () => {
    const commands: [string, object][] = [
      ["share", { op: "preview", project: "project-1" }],
      ["invite", { op: "create" }],
      ["approve", { op: "approve", invite: "invite-1", device: "device-c" }],
      ["revoke", { member: member.member }],
      ["end", {}],
      ["claim", { invite: "invite-1", secret: "s".repeat(43), name: "Dana" }],
      ["grantFile", { op: "grant", tree: "tree-1", path: "a.txt", policy: 0 }],
      ["grantOrigin", { op: "grant", origin: "https://api.example.com", purpose: "Test data", policy: 0 }],
    ];
    for (const [action, body] of commands) {
      await expect(dispatch(member, message(action, body)), action).rejects.toMatchObject({ code: "not_allowed" });
    }
  });

  it("refuses everything once the member is removed", async () => {
    await removeMember(owner, member.member);
    await expect(dispatch(member, message("history", { of: "events", after: 0, limit: 10 })))
      .rejects.toMatchObject({ code: "not_allowed" });
  });

  it("has no typing or file bytes without a connection", async () => {
    for (const request of [
      message("typing", { ...place, active: true }),
      message("download", { tree: "tree-1", path: "a.txt" }),
      message("attachment", { ...place, attachment: "a-1" }),
    ]) {
      await expect(dispatch(member, request)).rejects.toMatchObject({ code: "unsupported" });
    }
  });

  it("gives the owner no member connection", () => {
    let closed = 0;
    serveMember(owner, { send: () => {}, close: () => { closed++; }, onFrame: () => {} });
    expect(closed).toBe(1);
  });
});
