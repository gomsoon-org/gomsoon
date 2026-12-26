/**
 * A member's computer against a host: the real daemon, team journal, peer
 * handshake and setup server. WebRTC is the in-memory page and the key store a
 * stand-in; no VM, account or provider is used, and nothing is started or signalled.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type RunningDaemon } from "@gomsoon/daemon";
import { actorFor } from "@gomsoon/daemon/dist/team/roster.js";
import { generateRelayRouteSecret } from "@gomsoon/relay/route-auth";
import { startSignaling, type Signaling } from "@gomsoon/relay/signaling";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Network, page } from "./fake-page.test.support.js";
import { identityOf, type Vault } from "./invite.js";
import { teamMember, type MemberUpdate, type TeamMember } from "./member.js";
import { teamPeer, type TeamHost, type TeamPeer } from "./peer.js";

const refused = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const refuse = (command: string) => {
    refused.push(command);
    throw Object.assign(new Error("Nothing is started here"), { code: "ENOENT" });
  };
  return {
    ...real, spawn: refuse, fork: refuse, exec: refuse,
    execFile: (command: string, ...rest: unknown[]) =>
      command === "git" ? (real.execFile as (...args: unknown[]) => unknown)(command, ...rest) : refuse(command),
  };
});

const vault: Vault = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(Buffer.from(text).map((byte) => byte ^ 0x5a)),
  decryptString: (bytes) => Buffer.from(bytes.map((byte) => byte ^ 0x5a)).toString(),
};

type Json = Record<string, any>;

let dir = "";
let daemon: RunningDaemon;
let server: Signaling;
let net: Network;
let host: TeamHost;
let share = "";
let tree = "";
const members: TeamMember[] = [];
/** The device each named computer was approved as. */
const devices = new Map<string, string>();
const claimed: string[] = [];

const peer = (identity = identityOf(generateKeyPairSync("ed25519").privateKey)): TeamPeer => {
  const through = page(net);
  return teamPeer({
    signaling: `ws://127.0.0.1:${server.port}/signal`, stun: [], identity: async () => identity,
    engine: async () => through.engine, setupMs: 800, statusMs: 20, retryMs: 20,
  });
};

let asked = 0;
async function owner(action: string, body: Json, to = share): Promise<Json> {
  const [answer] = await daemon.team.owner.request({ version: 1, share: to, request: `owner-${++asked}`, action, body });
  expect(answer).not.toMatchObject({ type: "error" });
  return answer as Json;
}

const until = <T>(probe: () => T | Promise<T>) => vi.waitFor(async () => {
  const value = await probe();
  if (!value) throw new Error("Not yet");
  return value as NonNullable<T>;
}, { timeout: 5_000, interval: 10 });

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-member-")));
  const project = join(dir, "project");
  await mkdir(project);
  await writeFile(join(project, "app.ts"), "export const a = 1;\n".repeat(40_000));
  daemon = await startDaemon({
    homeDir: join(dir, "home"),
    autoDiscoverDefaultAccounts: false,
    notificationSender: { send: async () => ({ sent: true }) },
    accountRoots: { homeDir: join(dir, "userhome") },
    scannerRoots: { claudeDir: join(dir, "c"), codexDir: join(dir, "x"), geminiDir: join(dir, "g") },
    config: { host: "127.0.0.1", port: 0 },
  });
  const added = await fetch(`http://127.0.0.1:${daemon.port}/api/workspaces`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: project }),
  });
  tree = ((await added.json()) as Json).workspace.id;
  const preview = await owner("share", { op: "preview", project: tree }, "unshared");
  share = (await owner("share", { op: "start", project: tree, preview: preview.body.preview }, "unshared") as any).share;

  net = new Network();
  server = await startSignaling(0, { connections: 50, perMinute: 500 });
  claimed.length = 0;
  host = peer().host({
    routeSecret: generateRelayRouteSecret(),
    onMember: (actor, channel, closed) => {
      const close = daemon.team.serve(actor, channel);
      closed.addEventListener("abort", close, { once: true });
    },
    onClaim: (of) => void claimed.push(of),
  });
  await host.ready();
});

afterEach(async () => {
  for (const member of members.splice(0)) member.close();
  host.close();
  await server.close();
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
  expect(refused).toEqual([]);
});

/** One member computer. `invitation` is what a link it opens would lead to. */
function computer(name: string, device = peer()) {
  const updates: MemberUpdate[] = [];
  let invitation = "";
  const file = join(dir, name, "shares.sealed");
  const make = () => {
    const member = teamMember({
      file, vault, retryMs: 20,
      join: (_held, signal, events) => device.connect(invitation, signal, events),
      resume: (link, signal, events) => device.connect(link, signal, events),
      tell: (update) => void updates.push(update),
    });
    members.push(member);
    return member;
  };
  const events = () => updates.flatMap((update) =>
    update.type === "message" && "seq" in update.message ? [update.message as Json] : []);
  const state = () => updates.flatMap((update) => update.type === "status" ? [update.state] : []).at(-1);
  const invite = async () => {
    const created = await owner("invite", { op: "create" });
    invitation = await host.link(share, created.body.invite, created.body.secret);
    return created.body.invite as string;
  };
  /** Joins by name, with the owner comparing the number and approving. */
  const join_ = async (member: TeamMember) => {
    const id = await invite();
    const joined = member.join("held-link", name);
    const code = await until(() => updates.flatMap((u) => u.type === "status" && u.code ? [u.code] : []).at(-1));
    const claim = await until(async () => (await daemon.team.owner.claims(share)).find((c) => c.body.invite === id));
    expect(claim.body).toMatchObject({ name, code });
    devices.set(name, claim.body.device);
    await owner("approve", { op: "approve", invite: id, device: claim.body.device });
    expect(await joined).toBe(share);
  };
  return { make, updates, events, state, join: join_, file };
}

const seqs = (events: Json[]) => events.map((event) => event.seq);
const inOrder = (from: number, events: Json[]) => expect(seqs(events)).toEqual(events.map((_, at) => from + at));

describe("a member's computer", () => {
  it("joins by name, keeps only a sealed return link, and catches up in order after each break", async () => {
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    expect(claimed).toContain(share);
    await until(() => sam.events().find((e) => e.body.of === "member" && e.body.name === "Sam"));
    inOrder(1, sam.events());

    const stored = await readFile(sam.file);
    expect(stored.toString()).not.toContain("label=");
    expect(vault.decryptString(stored)).toContain("label=");
    expect(vault.decryptString(stored)).not.toContain("secret=");
    expect((await stat(sam.file)).mode & 0o777).toBe(0o600);

    const files = await member.request(share, "files", { tree, cursor: null });
    expect(files).toMatchObject({ type: "files", body: { files: ["app.ts"] } });
    const out = join(dir, "Sam", "copy.ts");
    await member.save(share, "download", { tree, path: "app.ts" }, out);
    expect((await readFile(out)).equals(await readFile(join(dir, "project", "app.ts")))).toBe(true);
    expect((await readdir(join(dir, "Sam"))).sort()).toEqual(["copy.ts", "shares.sealed"]);
    await expect(member.save(share, "download", { tree, path: "gone.ts" }, join(dir, "Sam", "none")))
      .rejects.toMatchObject({ code: "not_found" });
    expect((await readdir(join(dir, "Sam"))).sort()).toEqual(["copy.ts", "shares.sealed"]);

    member.disconnect(share);
    expect(sam.state()).toBe("stopped");
    await expect(member.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
    const seen = sam.events().length;
    const kim = computer("Kim");
    await kim.join(kim.make());
    expect(sam.events()).toHaveLength(seen);
    await member.connect(share);
    await until(() => sam.events().find((e) => e.body.of === "member" && e.body.name === "Kim"));
    inOrder(1, sam.events());

    // The network drops, and the computer comes back by itself.
    const before = sam.events().length;
    net.connections.forEach((connection) => connection.become("failed"));
    await until(() => sam.state() === "connected" && sam.updates.some((u) => u.type === "status" && u.state === "disconnected"));
    expect(await member.request(share, "files", { tree, cursor: null })).toMatchObject({ type: "files" });
    expect(sam.events()).toHaveLength(before);

    // The page is loaded again while the catch-up of a fresh connection is still on its way.
    member.disconnect(share);
    await member.connect(share);
    await member.replay(share);
    const again = sam.events().slice(before);
    expect(again).toHaveLength(before);
    inOrder(1, again);

    // The app starts again with what it saved.
    member.close();
    const restarted = sam.make();
    await restarted.resumeAll();
    await until(() => sam.state() === "connected");
    expect(await restarted.shares()).toEqual([{ share, connected: true }]);
  }, 30_000);

  it("reaches nothing after removal, and forgets a share it left", async () => {
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    const kim = computer("Kim");
    const other = kim.make();
    await kim.join(other);

    const removed = (await actorFor(share, devices.get("Sam")!))!.member;
    await owner("revoke", { member: removed });
    await until(() => sam.state() === "disconnected");
    await expect(member.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
    await expect(member.leave(share)).rejects.toMatchObject({ code: "unavailable" });
    await member.forget(share);
    expect(await member.shares()).toEqual([]);

    await other.leave(share);
    expect(kim.state()).toBe("left");
    expect(await other.shares()).toEqual([]);
    expect(vault.decryptString(await readFile(kim.file))).not.toContain("label=");
    await until(async () => !(await actorFor(share, devices.get("Kim")!)));
  }, 30_000);
});
