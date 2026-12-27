/**
 * The operations the app's page may ask for, on a host's computer and on a
 * member's: the real daemon, team journal, peer handshake and setup server.
 * WebRTC is the in-memory page and the key store a stand-in; no VM, account or
 * provider is used, and nothing is started or signalled.
 */
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type RunningDaemon } from "@gomsoon/daemon";
import { actorFor } from "@gomsoon/daemon/dist/team/roster.js";
import { ask } from "@gomsoon/daemon/dist/team/timeline.js";
import { deriveRelayRouteId, generateRelayRouteSecret } from "@gomsoon/relay/route-auth";
import { formatTeamLink } from "./invite.js";
import { startSignaling, type Signaling } from "@gomsoon/relay/signaling";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Network, page } from "./fake-page.test.support.js";
import type { Vault } from "./invite.js";
import { startShared, type Shared, type SharedOptions, type SharedUpdate } from "./wiring.js";

const guest = vi.hoisted(() => vi.fn());
vi.mock("@gomsoon/daemon/dist/team/guest.js", async (original) => ({
  ...await original<typeof import("@gomsoon/daemon/dist/team/guest.js")>(), openGuest: guest,
}));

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
let project = "";
let daemon: RunningDaemon;
let server: Signaling;
let net: Network;
let tree = "";
const sides: Shared[] = [];

const until = <T>(probe: () => T | Promise<T>) => vi.waitFor(async () => {
  const value = await probe();
  if (!value) throw new Error("Not yet");
  return value as NonNullable<T>;
}, { timeout: 5_000, interval: 10 });

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-wiring-")));
  project = join(dir, "project");
  await mkdir(project);
  await writeFile(join(project, "app.ts"), "export const a = 1;\n");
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
  net = new Network();
  server = await startSignaling(0, { connections: 50, perMinute: 500 });
});

afterEach(async () => {
  for (const side of sides.splice(0)) side.close();
  await server.close();
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
  expect(refused).toEqual([]);
});

/** A member's computer has a daemon of its own that nobody connects to. */
const otherDaemon = {
  serve: () => expect.unreachable(),
  connectOwner: () => expect.unreachable(),
  owner: { shares: () => [], onDestination: () => () => {} },
} as unknown as RunningDaemon["team"];

function computer(name: string, own: RunningDaemon["team"], env?: Record<string, string>) {
  const updates: SharedUpdate[] = [];
  const notified: string[] = [];
  let destination: string | undefined;
  const suggested: string[] = [];
  const through = page(net);
  const options: SharedOptions = {
    env: env ?? { GOMSOON_TEAM_SIGNALING_URL: `ws://127.0.0.1:${server.port}/signal` },
    folder: join(dir, name, "team-keys"),
    vault,
    engine: async () => through.engine,
    daemon: own,
    tell: (update) => void updates.push(update),
    notify: (title, body) => void notified.push(`${title}: ${body}`),
    chooseSave: async (file) => (suggested.push(file), destination),
    retryMs: 20,
  };
  const make = () => {
    const side = startShared(options);
    sides.push(side);
    return side;
  };
  return { make, updates, notified, suggested, saveTo: (path: string | undefined) => { destination = path; } };
}

let asked = 0;
const call = async (side: Shared, message: Json) => (await side.handle(message)) as Json;
/** The value of a call that has to succeed. */
async function value(side: Shared, message: Json): Promise<any> {
  const reply = await call(side, message);
  expect(reply).toMatchObject({ ok: true });
  return reply.value;
}
const teamRequest = (share: string, action: string, body: Json) =>
  ({ version: 1, share, request: `wiring-${++asked}`, action, body });
async function owner(side: Shared, share: string, action: string, body: Json): Promise<Json> {
  const [answer] = await value(side, { op: "owner.request", message: teamRequest(share, action, body) });
  expect(answer).not.toMatchObject({ type: "error" });
  return answer as Json;
}

async function shareProject(host: Shared): Promise<string> {
  const preview = await owner(host, "unshared", "share", { op: "preview", project: tree });
  return (await owner(host, "unshared", "share", { op: "start", project: tree, preview: preview.body.preview }) as any).share;
}

/** Opens an invite of the host's on the member's computer, joins by name and has the owner approve. */
async function join_(
  host: ReturnType<typeof computer>, hostSide: Shared, member: ReturnType<typeof computer>, memberSide: Shared,
  share: string, name: string,
) {
  const invite = await owner(hostSide, share, "invite", { op: "create" });
  expect(invite.body).not.toHaveProperty("secret");
  memberSide.openLink(invite.body.link);
  const link = (await value(memberSide, { op: "status" })).invitation as string;
  expect(member.updates).toContainEqual({ type: "invitation", link });
  // Another link's name joins nothing: the user has agreed to one invitation.
  expect(await call(memberSide, { op: "join", link: "another", name })).toEqual({ ok: false, code: "replaced" });
  let joined!: Promise<Json>;
  await until(async () => {
    joined = call(memberSide, { op: "join", link, name });
    // A host that the setup server does not have waiting yet answers at once.
    const early = await Promise.race([joined, new Promise<undefined>((done) => setTimeout(done, 150))]);
    return !early || early.ok;
  });
  const claim = await until(async () => (await value(hostSide, { op: "owner.claims", share }) as Json[])
    .find((found) => found.body.invite === invite.body.invite));
  expect(claim.body.name).toBe(name);
  await until(() => host.notified.find((text) => text.includes(name)));
  expect(host.notified.join()).not.toContain(claim.body.code);
  expect(host.updates).toContainEqual({ type: "claims", share, claims: [claim] });
  await owner(hostSide, share, "approve", { op: "approve", invite: invite.body.invite, device: claim.body.device });
  expect(await joined).toEqual({ ok: true, value: { share } });
  return invite.body.link as string;
}

describe("shared projects in the app", () => {
  it("shares, invites, joins, works and comes back using only the app's own operations", async () => {
    const host = computer("host", daemon.team);
    const sam = computer("sam", otherDaemon);
    const hostSide = host.make();
    let samSide = sam.make();
    const share = await shareProject(hostSide);
    const invited = await join_(host, hostSide, sam, samSide, share, "Sam");

    expect(await value(samSide, { op: "status" })).toEqual({
      configured: true, invitation: null, shares: [{ share, connected: true }], owned: [],
    });
    expect((await value(hostSide, { op: "status" })).owned).toEqual([{ share, project: tree, ended: false, policy: 0 }]);
    expect(await value(samSide, { op: "request", share, action: "files", body: { tree, cursor: null } }))
      .toMatchObject({ type: "files", body: { files: ["app.ts"] } });

    // A file's bytes and leaving have calls of their own, which see to the rest.
    for (const [action, body] of [["download", { tree, path: "app.ts" }], ["attachment", {}], ["leave", {}]] as const) {
      expect(await call(samSide, { op: "request", share, action, body })).toEqual({ ok: false, code: "unsupported" });
    }

    // The page never names where a file goes: the user does, in the system's own dialog.
    const file = { op: "save", share, kind: "download", body: { tree, path: "app.ts" } };
    expect(await value(samSide, file)).toEqual({ saved: false });
    await mkdir(join(dir, "out"));
    sam.saveTo(join(dir, "out", "copy.ts"));
    expect(await value(samSide, { ...file, destination: join(dir, "elsewhere.ts") })).toEqual({ saved: true });
    expect(await readFile(join(dir, "out", "copy.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(await readdir(dir)).not.toContain("elsewhere.ts");
    expect(sam.suggested).toEqual(["app.ts", "app.ts"]);
    expect(await call(samSide, { ...file, body: { tree, path: "gone.ts" } })).toEqual({ ok: false, code: "not_found" });

    // The owner's own window, over no network.
    await value(hostSide, { op: "owner.open", share });
    const heard = () => host.updates.flatMap((u) => u.type === "owner" && u.share === share ? [u.message as Json] : []);
    const history = teamRequest(share, "history", { of: "events", after: 0, limit: 500 });
    await value(hostSide, { op: "owner.send", share, message: history });
    await until(() => heard().find((m) => m.request === history.request && m.type === "accepted"));
    expect(heard().some((m) => m.body.of === "member" && m.body.name === "Sam")).toBe(true);
    // What only its own call may carry: a secret, and a file's bytes.
    for (const [action, body] of [["invite", { op: "create" }], ["download", { tree, path: "app.ts" }]] as const) {
      expect(await call(hostSide, { op: "owner.send", share, message: teamRequest(share, action, body) }))
        .toEqual({ ok: false, code: "unsupported" });
    }
    expect(await call(hostSide, { op: "owner.send", share, message: { share, request: "half" } }))
      .toEqual({ ok: false, code: "invalid" });
    await value(hostSide, { op: "owner.close", share });
    expect(await call(hostSide, { op: "owner.send", share, message: history })).toEqual({ ok: false, code: "not_found" });

    // The app starts again with what it saved.
    samSide.close();
    samSide = sam.make();
    await until(async () => (await value(samSide, { op: "status" })).shares[0]?.connected);
    samSide.wake();
    await value(samSide, { op: "disconnect", share });
    expect((await value(samSide, { op: "status" })).shares).toEqual([{ share, connected: false }]);
    await value(samSide, { op: "connect", share });
    await value(samSide, { op: "replay", share });
    await value(samSide, { op: "leave", share });
    // The host's word that it has happened comes as an update of its own.
    await until(() => sam.updates.find((u) => u.type === "status" && u.state === "left"));
    expect((await value(samSide, { op: "status" })).shares).toEqual([]);

    // Neither a return link nor an invite's secret reaches the page or a notification.
    const secret = new URLSearchParams(invited.split("#")[1]).get("secret")!;
    const told = JSON.stringify([sam.updates, host.updates, host.notified]);
    for (const held of ["label=", secret, dir]) expect(told).not.toContain(held);
  }, 30_000);

  it("saves and shows files for the owner and a member, each within what they may see", async () => {
    await writeFile(join(project, ".env"), "SECRET=1\n");
    await writeFile(join(project, "blob.bin"), Buffer.from([1, 0, 2]));
    await writeFile(join(project, "big.txt"), "x".repeat(1024 * 1024 + 1));
    const host = computer("host", daemon.team);
    const sam = computer("sam", otherDaemon);
    const hostSide = host.make();
    const samSide = sam.make();
    const share = await shareProject(hostSide);
    await join_(host, hostSide, sam, samSide, share, "Sam");
    const text = "export const a = 1;\n";

    for (const [side, view] of [[hostSide, "owner.view"], [samSide, "view"]] as const) {
      const look = (path: string) => call(side, { op: view, share, kind: "download", body: { tree, path } });
      expect(await look("app.ts")).toEqual({ ok: true, value: { size: text.length, text } });
      expect(await look("blob.bin")).toEqual({ ok: true, value: { size: 3, text: null, reason: "not_text" } });
      expect(await look("big.txt")).toEqual({ ok: true, value: { size: 1024 * 1024 + 1, text: null, reason: "too_large" } });
      expect(await look(".env")).toEqual({ ok: false, code: "not_found" });
      expect(await call(side, { op: view, share, kind: "send", body: {} })).toEqual({ ok: false, code: "invalid" });
      expect(await call(side, {
        op: view, share, kind: "heldFile", body: { tree, change: "run-1", revision: 1, path: "app.ts" },
      })).toEqual({ ok: false, code: "not_found" });
    }

    // The owner's copy goes where the owner says, and nowhere the page names.
    const save = { op: "owner.save", share, kind: "download", body: { tree, path: "app.ts" } };
    expect(await value(hostSide, save)).toEqual({ saved: false });
    await mkdir(join(dir, "mine"));
    host.saveTo(join(dir, "mine", "copy.ts"));
    expect(await value(hostSide, { ...save, destination: join(dir, "elsewhere.ts") })).toEqual({ saved: true });
    expect(await readFile(join(dir, "mine", "copy.ts"), "utf8")).toBe(text);
    expect(await readdir(join(dir, "mine"))).toEqual(["copy.ts"]);
    expect(host.suggested).toEqual(["app.ts", "app.ts"]);
    expect(await call(hostSide, { ...save, body: { tree, path: ".env" } })).toEqual({ ok: false, code: "not_found" });
    expect(await readdir(join(dir, "mine"))).toEqual(["copy.ts"]);

    // Held content has calls of its own, like any file's bytes.
    const held = { tree, change: "run-1", revision: 1, path: "app.ts" };
    await value(hostSide, { op: "owner.open", share });
    expect(await call(hostSide, { op: "owner.send", share, message: teamRequest(share, "heldFile", held) }))
      .toEqual({ ok: false, code: "unsupported" });
    expect(await call(samSide, { op: "request", share, action: "heldFile", body: held }))
      .toEqual({ ok: false, code: "unsupported" });
    await value(hostSide, { op: "owner.close", share });

    await value(hostSide, { op: "owner.request", message: teamRequest(share, "end", {}) });
    expect(await call(hostSide, save)).toEqual({ ok: false, code: "not_allowed" });
  }, 30_000);

  it("tells the owner of an address a run was refused, and lists what is allowed", async () => {
    const host = computer("host", daemon.team);
    const side = host.make();
    const share = await shareProject(side);
    const origin = "https://api.example.com";
    const owning = (await actorFor(share, "host"))!;
    // Raised here as a run would raise it; refusing a connection takes a VM.
    const question = {
      version: 1, share, request: "run-request", type: "origin",
      body: { origin, run: "run-1", member: "member-1", policy: 0 },
    } as const;
    const withdraw = ask(share, owning.member, question);
    expect(host.notified).toEqual([expect.stringContaining(origin)]);
    expect(host.updates).toContainEqual({ type: "owner", share, message: question });
    // With the owner's connection open the page hears it from there, once.
    await value(side, { op: "owner.open", share });
    expect(host.updates.filter((u) => u.type === "owner" && (u.message as Json).type === "origin")).toHaveLength(2);
    withdraw();

    expect(await value(side, { op: "owner.destinations", share })).toEqual({ policy: 0, allowed: [] });
    await owner(side, share, "grantOrigin", { op: "grant", origin, purpose: "Test data", policy: 0 });
    expect(await value(side, { op: "owner.destinations", share })).toEqual({ policy: 0, allowed: [origin] });
    side.close();
    ask(share, owning.member, question)();
    expect(host.notified).toHaveLength(1);
  }, 30_000);

  it("lets a provisioned operator take ordinary setup limits without exposing a key", async () => {
    const secret = generateRelayRouteSecret();
    const operator = deriveRelayRouteId(secret);
    const limited = await startSignaling(0, { connections: 1, perMinute: 1 }, { operators: [operator], maxSockets: 10 });
    const folder = join(dir, "operator", "team-keys");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "route.key"), vault.encryptString(secret));
    const side = computer("operator", otherDaemon, {
      GOMSOON_TEAM_SIGNALING_URL: `ws://127.0.0.1:${limited.port}/signal`,
      GOMSOON_TEAM_OPERATOR_ROUTE: operator,
    }).make();
    try {
      const status = await value(side, { op: "status" });
      expect(status.ordinary).toBe(true);
      expect(JSON.stringify(status)).not.toContain(secret);
      side.openLink(formatTeamLink({
        route: deriveRelayRouteId(generateRelayRouteSecret()), host: "a".repeat(64),
        share: "project", invite: "invitation", secret: generateRelayRouteSecret(),
      }));
      const link = (await value(side, { op: "status" })).invitation;
      const attempt = () => call(side, { op: "join", link, name: "Sam" });
      await until(async () => (await attempt()).code === "rate");
      await value(side, { op: "ordinary", enabled: false });
      expect((await attempt()).code).toBe("host_offline");
      await value(side, { op: "ordinary", enabled: true });
      expect((await attempt()).code).toBe("rate");
    } finally {
      side.close();
      await limited.close();
    }
  });

  it("lets a reloaded owner cancel outstanding invitations without recovering a link", async () => {
    const host = computer("host", daemon.team);
    const side = host.make();
    const share = await shareProject(side);
    const { body: { invite, expiresAt } } = await owner(side, share, "invite", { op: "create" });
    side.close();
    const reopened = host.make();
    expect(await value(reopened, { op: "owner.invites", share })).toEqual([{ invite, expiresAt }]);
    await owner(reopened, share, "invite", { op: "cancel", invite });
    expect(await value(reopened, { op: "owner.invites", share })).toEqual([]);
    expect((await call(computer("guest", otherDaemon).make(), { op: "owner.invites", share })).ok).toBe(false);
  });

  it("keeps live and owned controls when the membership vault cannot open", async () => {
    const host = computer("host", daemon.team);
    const side = host.make();
    const sam = computer("sam", otherDaemon);
    const member = sam.make();
    const share = await shareProject(side);
    await join_(host, side, sam, member, share, "Sam");
    const broken = vi.spyOn(vault, "decryptString").mockImplementation(() => { throw new Error("private"); });
    try {
      expect(await member.handle({ op: "status" })).toEqual({ ok: true, value: {
        configured: true, invitation: null, shares: [{ share, connected: true }], owned: [], storageError: true,
      } });
      await writeFile(join(dir, "host", "team-keys", "shares.sealed"), "bad");
      expect(await side.handle({ op: "status" })).toMatchObject({ ok: true, value: {
        configured: true, owned: [{ share, ended: false }], storageError: true,
      } });
      expect((await owner(side, share, "end", {})).type).toBe("accepted");
    } finally {
      broken.mockRestore();
    }
  });

  it("routes cancellation to the outstanding start and reports late cancellation", async () => {
    const side = computer("host", daemon.team).make();
    const preview = await owner(side, "unshared", "share", { op: "preview", project: tree });
    const message = teamRequest("unshared", "share", { op: "start", project: tree, preview: preview.body.preview });
    const pending = call(side, { op: "owner.request", message });
    expect(await value(side, { op: "owner.cancelStart", request: message.request })).toBe(true);
    expect(await pending).toMatchObject({ ok: true, value: [{ type: "error", body: { code: "interrupted" } }] });
    expect(await value(side, { op: "owner.shares" })).toEqual([]);
    const share = await shareProject(side);
    expect(await value(side, { op: "owner.cancelStart", request: message.request })).toBe(false);
    expect(await value(side, { op: "owner.shares" })).toMatchObject([{ share, ended: false }]);
  });

  it("reports isolation only after a guest starts and closes", async () => {
    const side = computer("host", daemon.team).make();
    guest.mockRejectedValueOnce(new Error("private failure"))
      .mockResolvedValueOnce({ close: async () => { throw new Error("still running"); } })
      .mockResolvedValueOnce({ close: async () => {} });
    expect(await side.handle({ op: "owner.prepare" })).toEqual({ ok: false, code: "isolation_failed" });
    expect(await side.handle({ op: "owner.prepare" })).toEqual({ ok: false, code: "isolation_failed" });
    expect(await value(side, { op: "owner.prepare" })).toEqual({ ready: true });
  });

  it("cancels the pending handshake without admitting a member", async () => {
    const host = computer("host", daemon.team).make();
    const person = computer("person", otherDaemon);
    const side = person.make();
    const share = await shareProject(host);
    const invite = await owner(host, share, "invite", { op: "create" });
    side.openLink(invite.body.link);
    const { invitation: link } = await value(side, { op: "status" });
    let joined!: Promise<Json>;
    await until(async () => {
      joined = call(side, { op: "join", link, name: "Sam" });
      return !(await Promise.race([joined, new Promise<undefined>((done) => setTimeout(done, 150))]));
    });
    await until(() => person.updates.find(u => u.type === "status" && u.state === "waiting"));
    await value(side, { op: "cancelJoin", link });
    expect((await joined).ok).toBe(false);
    expect((await value(side, { op: "status" })).shares).toEqual([]);
  });

  it("answers with a code alone for what it does not understand or cannot do", async () => {
    const host = computer("host", daemon.team);
    const side = host.make();
    for (const message of [undefined, "status", {}, { op: "nonsense" }, { op: "connect" }, { op: "join", link: 1 }]) {
      expect(await side.handle(message)).toEqual({ ok: false, code: "invalid" });
    }
    expect(await call(side, { op: "connect", share: "unknown" })).toEqual({ ok: false, code: "not_found" });
    expect(await call(side, { op: "request", share: "unknown", action: "files", body: { tree, cursor: null } }))
      .toEqual({ ok: false, code: "unavailable" });
    // The journal's own answer for a share it has no record of.
    expect(await call(side, { op: "owner.open", share: "unknown" })).toEqual({ ok: false, code: "unavailable" });
  });

  it("is off without a setup server, but still lets the owner clear what is left", async () => {
    const host = computer("host", daemon.team, {});
    const side = host.make();
    side.openLink("gomsoon://team#cut-short");
    side.wake();
    expect(host.updates).toEqual([]);
    for (const message of [
      { op: "status" }, { op: "join", link: "x", name: "Sam" }, { op: "owner.open", share: "x" },
      { op: "owner.request", message: teamRequest("unshared", "share", { op: "preview", project: tree }) },
    ]) {
      expect(await side.handle(message)).toEqual({ ok: false, code: "unsupported" });
    }
    expect(await value(side, { op: "owner.shares" })).toEqual([]);
    expect(await call(side, { op: "owner.held", share: "unknown" })).toMatchObject({ ok: false });
  });
});
