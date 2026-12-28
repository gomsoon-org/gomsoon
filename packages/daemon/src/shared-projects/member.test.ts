/**
 * A member's computer against a host: the real daemon, team journal, peer
 * handshake and setup server. WebRTC is the in-memory page and the key store a
 * stand-in; no VM, account or provider is used, and nothing is started or signalled.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type RunningDaemon } from "../index.js";
import { actorFor } from "../team/roster.js";
import { ask as question } from "../team/timeline.js";
import { teamPipe } from "../team/wire.js";
import { generateRelayRouteSecret } from "@gomsoon/relay/route-auth";
import { startSignaling, type Signaling } from "@gomsoon/relay/signaling";
import { TeamResponseSchema } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Network, page } from "./fake-page.test.support.js";
import { identityOf, type Vault } from "./invite.js";
import { teamMember, type MemberUpdate, type TeamMember } from "./member.js";
import { TeamConnectError, teamPeer, type TeamHost, type TeamPeer } from "./peer.js";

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

/** How looking for or removing a leave mark goes wrong, and what runs in the middle of looking. */
const marks = vi.hoisted(() => ({
  fails: undefined as undefined | string,
  during: undefined as undefined | (() => void),
  /** No mark can be removed. */
  stuck: false,
  /** The next save of the list waits for this, and fails when it rejects. */
  hold: undefined as undefined | Promise<void>,
  /** The saved list cannot be read from the disk. */
  unreadable: false,
}));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const rmSync = (...args: Parameters<typeof real.rmSync>) => {
    // What is not there is removed by doing nothing, stuck or not.
    if (marks.stuck && String(args[0]).includes(".left-") && real.existsSync(args[0])) {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    }
    return real.rmSync(...args);
  };
  return { ...real, rmSync };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const lstat = async (...args: Parameters<typeof real.lstat>) => {
    if (String(args[0]).includes(".left-")) {
      const then = marks.during;
      marks.during = undefined;
      then?.();
      if (marks.fails) throw Object.assign(new Error(marks.fails), { code: marks.fails });
    }
    return real.lstat(...args);
  };
  const { existsSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const rm = async (...args: Parameters<typeof real.rm>) => {
    if (marks.stuck && String(args[0]).includes(".left-") && existsSync(args[0])) {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    }
    return real.rm(...args);
  };
  const open = async (...args: Parameters<typeof real.open>) => {
    const held = args[1] === "wx" && String(args[0]).includes("shares.sealed.") ? marks.hold : undefined;
    if (held) {
      marks.hold = undefined;
      await held;
    }
    return real.open(...args);
  };
  const readFile = async (...args: Parameters<typeof real.readFile>) => {
    if (marks.unreadable && String(args[0]).endsWith("shares.sealed")) {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    }
    return real.readFile(...args);
  };
  return { ...real, lstat, rm, open, readFile };
});

type Json = Record<string, any>;

let dir = "";
let daemon: RunningDaemon;
let server: Signaling;
let net: Network;
let host: TeamHost;
/** Starts the host again as it was: the same device on the same route. */
let serve: () => TeamHost;
let share = "";
let tree = "";
const members: TeamMember[] = [];
/** The device each named computer was approved as. */
const devices = new Map<string, string>();
const claimed: string[] = [];
/** Answers the next connections in the daemon's place, when a test needs what only a VM could make. */
let standIn: RunningDaemon["team"]["serve"] | undefined;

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
  standIn = undefined;
  const hosting = peer();
  const routeSecret = generateRelayRouteSecret();
  serve = () => hosting.host({
    routeSecret,
    onMember: (actor, channel, closed) => {
      const close = (standIn ?? daemon.team.serve)(actor, channel);
      closed.addEventListener("abort", close, { once: true });
    },
    onClaim: (of) => void claimed.push(of),
  });
  host = serve();
  await host.ready();
});

afterEach(async () => {
  for (const member of members.splice(0)) member.close();
  host.close();
  await server.close();
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
  expect(refused).toEqual([]);
  [marks.fails, marks.during, marks.stuck, marks.hold] = [undefined, undefined, false, undefined];
  marks.unreadable = false;
});

interface Options {
  /** How many silent answers end the trying. */
  tries?: number;
  /** Runs in place of the handshake that tells the host of a leave; `real` is that handshake. */
  depart?(real: () => Promise<{ cleared: boolean }>): Promise<{ cleared: boolean }>;
  /** Sees what is about to be sealed into the saved list; throwing fails the save. */
  onSave?(text: string): void;
  /** Runs as the saved list is about to be opened; throwing fails the opening. */
  onOpen?(): void;
}

/** One member computer. `invitation` is what a link it opens would lead to. */
function computer(name: string, { tries, depart, onSave, onOpen }: Options = {}) {
  const sealing: Vault = {
    ...vault,
    encryptString: (text) => (onSave?.(text), vault.encryptString(text)),
    decryptString: (bytes) => (onOpen?.(), vault.decryptString(bytes)),
  };
  const device = peer();
  /** How often a saved link was used to reach the host again. */
  const reached = { again: 0, leaving: 0 };
  /** How many joins the host has admitted. */
  const admissions = { count: 0 };
  const updates: MemberUpdate[] = [];
  let invitation = "";
  const file = join(dir, name, "shares.sealed");
  const make = () => {
    const member = teamMember({
      file, vault: sealing, retryMs: 20, tries,
      join: (_held, signal, events) => device.connect(invitation, signal, events)
        .then((channel) => (admissions.count++, channel)),
      resume: (link, signal, events) => (reached.again++, device.connect(link, signal, events)),
      depart: (link, signal) => {
        reached.leaving++;
        const real = () => device.depart(link, signal);
        return depart ? depart(real) : real();
      },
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
  const reasons = () => updates.flatMap((update) => update.type === "status" && update.reason ? [update.reason] : []);
  return { make, updates, events, state, reasons, reached, admissions, join: join_, file };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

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

  it("shows a file's bytes without writing them down, up to a stated size", async () => {
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    const source = await readFile(join(dir, "project", "app.ts"));
    const file = { tree, path: "app.ts" };

    const shown = await member.view(share, "download", file, source.length);
    expect(shown.size).toBe(source.length);
    expect(shown.bytes?.equals(source)).toBe(true);
    // Too large is said, with the size, and nothing of the content is kept.
    expect(await member.view(share, "download", file, source.length - 1)).toEqual({ size: source.length });
    await expect(member.view(share, "download", { tree, path: "gone.ts" }, 10)).rejects.toMatchObject({ code: "not_found" });
    expect(await member.request(share, "files", { tree, cursor: null })).toMatchObject({ type: "files" });
    // What this computer asked for itself is not handed to the page.
    const told = sam.updates.flatMap((u) => u.type === "message" && "type" in u.message ? [u.message.type] : []);
    expect(told).not.toContain("transfer");
    expect(await readdir(join(dir, "Sam"))).toEqual(["shares.sealed"]);
  }, 30_000);

  it("saves and shows one file of a held change in the version it names", async () => {
    const held = Buffer.from("as the run left it\n");
    const asked: unknown[] = [];
    // A stand-in for the host: making a held change takes a VM.
    standIn = (_actor, channel) => {
      const pipe = teamPipe(channel, {
        message: async (value) => {
          const { request, action, body } = value as { request: string; action: string; body: Json };
          const reply = (type: string, answer: object) => pipe.send({ version: 1, share, request, type, body: answer });
          if (action !== "heldFile") return void await reply("accepted", { seq: 0, run: null });
          asked.push(body);
          await reply("heldFile", { transfer: "held-1", ...body, size: held.length });
          await pipe.chunk("held-1", held.byteLength, async () => held);
          await reply("transfer", { transfer: "held-1", state: "done" });
        },
      });
      return () => {};
    };
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    const file = { tree, change: "run-1", revision: 1, path: "app.ts" };

    await member.save(share, "heldFile", file, join(dir, "Sam", "held.ts"));
    expect(await readFile(join(dir, "Sam", "held.ts"))).toEqual(held);
    expect((await member.view(share, "heldFile", file, 100)).bytes).toEqual(held);
    expect(asked).toEqual([file, file]);
  }, 30_000);

  it("keeps waiting for a send's answer when a notice about its run comes first", async () => {
    // A run that is over at once can be spoken of before its request is answered.
    standIn = (_actor, channel) => {
      const pipe = teamPipe(channel, {
        message: async (value) => {
          const { request, action } = value as { request: string; action: string };
          const reply = (type: string, body: object) => pipe.send({ version: 1, share, request, type, body });
          if (action === "send") await reply("limit", { run: "run-1", provider: "codex", resumeAt: null });
          await reply("accepted", { seq: 0, run: action === "send" ? "run-1" : null });
        },
      });
      return () => {};
    };
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);

    const answer = await member.request(share, "send",
      { tree, chat: null, provider: "codex", text: "Go", mode: "auto" });
    expect(answer).toMatchObject({ type: "accepted", body: { run: "run-1" } });
    const told = sam.updates.flatMap((u) => u.type === "message" && "type" in u.message ? [u.message.type] : []);
    expect(told).toEqual(["limit", "accepted"]);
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
    await member.forget(share);
    expect(await member.shares()).toEqual([]);

    await other.leave(share);
    // Closed here at once, whatever the host has heard.
    await expect(other.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
    await until(() => kim.state() === "left");
    expect(await other.shares()).toEqual([]);
    expect(vault.decryptString(await readFile(kim.file))).not.toContain("label=");
    await until(async () => !(await actorFor(share, devices.get("Kim")!)));
  }, 30_000);

  it("closes a share at once when leaving, and tells the host when it can, across a restart", async () => {
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    await until(() => sam.events().length);
    host.close();
    await until(() => sam.state() === "disconnected");

    await member.leave(share);
    expect(sam.state()).toBe("leaving");
    const since = sam.updates.length;
    expect(await member.shares()).toEqual([{ share, connected: false, leaving: true }]);
    await expect(member.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
    expect(vault.decryptString(await readFile(sam.file))).toContain('"leaving":true');

    member.close();
    const again = sam.make();
    const before = sam.reached.again;
    await again.resumeAll();
    await until(() => sam.reasons().includes("host_offline"));
    // Trying again is asking to have left, never to be back in.
    await again.connect(share);
    expect(await again.shares()).toEqual([{ share, connected: false, leaving: true }]);
    expect(await actorFor(share, devices.get("Sam")!)).toBeDefined();

    host = serve();
    await host.ready();
    again.wake();
    await until(() => sam.state() === "left");
    expect(await actorFor(share, devices.get("Sam")!)).toBeUndefined();
    expect(await again.shares()).toEqual([]);
    expect(vault.decryptString(await readFile(sam.file))).not.toContain("label=");
    expect(sam.reached.again).toBe(before);
    const after = sam.updates.slice(since);
    expect(after.filter((update) => update.type === "message")).toEqual([]);
    expect(after.filter((update) => update.type === "status" && update.state === "connected")).toEqual([]);
  }, 30_000);

  it("claims nothing when the host's answer is lost, and stops asking until told to", async () => {
    let lose = true;
    const sam = computer("Sam", {
      tries: 2,
      depart: async (real) => {
        const answer = await real();
        if (!lose) return answer;
        // The host has acted, and the connection went before its word arrived.
        lose = false;
        throw new TeamConnectError("closed");
      },
    });
    const member = sam.make();
    await sam.join(member);

    await member.leave(share);
    await until(() => sam.reasons().includes("unconfirmed"));
    expect(await actorFor(share, devices.get("Sam")!)).toBeUndefined();
    expect(sam.state()).toBe("leaving");
    // The lost one, and two met with silence.
    expect(sam.reached.leaving).toBe(3);
    await sleep(300);
    expect(sam.reached.leaving).toBe(3);
    expect(await member.shares()).toEqual([{ share, connected: false, leaving: true, stopped: true }]);

    await member.connect(share);
    expect(sam.reached.leaving).toBeGreaterThan(3);
    await member.forget(share);
    expect(await member.shares()).toEqual([]);
    expect(sam.updates.filter((update) => update.type === "status" && update.state === "left")).toEqual([]);
  }, 30_000);

  it("stops reaching for a host that no longer answers, though not for one that is off", async () => {
    const sam = computer("Sam", { tries: 2 });
    const member = sam.make();
    await sam.join(member);

    host.close();
    await until(() => sam.reached.again > 3);
    expect(sam.state()).not.toBe("stopped");
    host = serve();
    await host.ready();
    member.wake();
    await until(() => sam.state() === "connected");

    await owner("revoke", { member: (await actorFor(share, devices.get("Sam")!))!.member });
    await until(() => sam.state() === "stopped");
    expect(sam.reasons().at(-1)).toBe("unanswered");
    const tried = sam.reached.again;
    await sleep(300);
    member.wake();
    expect(sam.reached.again).toBe(tried);
    expect(await member.shares()).toEqual([{ share, connected: false, stopped: true }]);

    // Still so after a restart, until the user asks.
    member.close();
    const again = sam.make();
    await again.resumeAll();
    again.wake();
    expect(sam.reached.again).toBe(tried);
    expect(sam.state()).toBe("stopped");
    expect(await again.shares()).toEqual([{ share, connected: false, stopped: true }]);
    await again.connect(share);
    expect(sam.reached.again).toBe(tried + 1);
  }, 30_000);

  it("opens nothing that was given up while its link was being saved", async () => {
    /** Runs once, in the middle of the next save. */
    let during: (() => unknown) | undefined;
    const onSave = () => {
      const then = during;
      during = undefined;
      if (then) queueMicrotask(then);
    };
    const sam = computer("Sam", { onSave });
    const member = sam.make();
    during = () => member.disconnect(share);
    await sam.join(member);
    await sleep(200);
    expect(sam.state()).toBe("stopped");
    expect(sam.events()).toEqual([]);
    await expect(member.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
    expect(await member.shares()).toEqual([{ share, connected: false }]);

    const kim = computer("Kim", { onSave, depart: () => new Promise(() => {}) });
    const other = kim.make();
    during = () => void other.leave(share);
    await kim.join(other);
    await sleep(200);
    expect(kim.state()).toBe("leaving");
    expect(kim.events()).toEqual([]);
    expect(await other.shares()).toEqual([{ share, connected: false, leaving: true }]);
  }, 30_000);

  it("does not connect again after a leave that could not be written down", async () => {
    let broken = false;
    const sam = computer("Sam", { onSave: () => { if (broken) throw new Error("No room"); } });
    const member = sam.make();
    await sam.join(member);
    host.close();
    await until(() => sam.state() === "disconnected");
    broken = true;
    await expect(member.leave(share)).rejects.toThrow("No room");
    member.close();
    broken = false;

    const before = sam.reached.again;
    const again = sam.make();
    await again.resumeAll();
    expect(await again.shares()).toEqual([{ share, connected: false, leaving: true }]);
    host = serve();
    await host.ready();
    again.wake();
    await until(() => sam.state() === "left");
    expect(sam.reached.again).toBe(before);
    expect(await again.shares()).toEqual([]);
    expect(await readdir(join(dir, "Sam"))).toEqual(["shares.sealed"]);
  }, 30_000);

  /**
   * Joined, then left in a way the list could not record: only the mark says so,
   * and the host has not heard.
   */
  async function leftUnrecorded() {
    let broken = false;
    const sam = computer("Sam", {
      onSave: () => { if (broken) throw new Error("No room"); },
      depart: () => new Promise(() => {}),
    });
    const member = sam.make();
    await sam.join(member);
    broken = true;
    await expect(member.leave(share)).rejects.toThrow("No room");
    member.close();
    broken = false;
    sam.updates.length = 0;
    return { sam, breaks: () => { broken = true; } };
  }

  /** The app starts again with what it saved, and stays connected. */
  async function startsConnected(sam: ReturnType<typeof computer>) {
    const leaving = sam.reached.leaving;
    sam.updates.length = 0;
    const later = sam.make();
    // Not awaited: a leave sent here would never be answered.
    void later.resumeAll();
    await until(() => sam.reached.leaving > leaving || sam.state() === "connected");
    expect(sam.reached.leaving).toBe(leaving);
    expect(await later.shares()).toEqual([{ share, connected: true }]);
    expect(await actorFor(share, devices.get("Sam")!)).toBeDefined();
  }

  it.each([false, true])(
    "never leaves a new membership for what an earlier one left behind, mark stuck: %s", async (stuck) => {
      const { sam } = await leftUnrecorded();
      await owner("revoke", { member: (await actorFor(share, devices.get("Sam")!))!.member });
      marks.stuck = stuck;
      const again = sam.make();
      await sam.join(again);
      again.close();
      await startsConnected(sam);
    }, 30_000);

  it("takes the same membership up again once its mark is gone", async () => {
    const { sam } = await leftUnrecorded();
    const again = sam.make();
    expect(await again.join("held-link", "Sam")).toBe(share);
    again.close();
    await startsConnected(sam);
    expect(await readdir(join(dir, "Sam"))).toEqual(["shares.sealed"]);
  }, 30_000);

  it("refuses the same membership while its mark cannot be removed, and the leave stands", async () => {
    const { sam } = await leftUnrecorded();
    const saved = await readFile(sam.file);
    marks.stuck = true;
    const again = sam.make();
    await expect(again.join("held-link", "Sam")).rejects.toMatchObject({ code: "unavailable" });
    expect(sam.state()).toBe("refused");
    await expect(again.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
    expect(await readFile(sam.file)).toEqual(saved);
    again.close();

    const later = sam.make();
    void later.resumeAll();
    await until(() => sam.reached.leaving > 1);
    expect(await later.shares()).toEqual([{ share, connected: false, leaving: true }]);
    expect(sam.reached.again).toBe(0);
  }, 30_000);

  it("refuses the same membership when a saved leave of it cannot be written over", async () => {
    let broken = false;
    const sam = computer("Sam", {
      onSave: () => { if (broken) throw new Error("No room"); },
      depart: () => new Promise(() => {}),
    });
    const member = sam.make();
    await sam.join(member);
    await member.leave(share);
    broken = true;
    await expect(member.join("held-link", "Sam")).rejects.toMatchObject({ code: "unavailable" });
    await sleep(100);
    await expect(member.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
    expect(await member.shares()).toEqual([{ share, connected: false, leaving: true }]);
  }, 30_000);

  /** Joined and left, the leave written down in the list or, when that failed, by its mark alone. */
  async function leftBy(record: "the list" | "its mark") {
    const faults = { save: false, open: false };
    const sam = computer("Sam", {
      onSave: () => { if (faults.save) throw new Error("No room"); },
      onOpen: () => { if (faults.open) throw new Error("No key"); },
      depart: () => new Promise(() => {}),
    });
    const member = sam.make();
    await sam.join(member);
    faults.save = record === "its mark";
    await member.leave(share).catch(() => {});
    faults.save = false;
    return { sam, member, faults };
  }

  it.each([
    ["the list", "cannot be read"], ["the list", "cannot be opened"], ["the list", "cannot be written"],
    ["its mark", "cannot be read"], ["its mark", "cannot be opened"], ["its mark", "cannot be written"],
  ] as const)(
    "holds a rejoin and keeps the leave that %s records, when the list %s", async (record, fault) => {
      const { sam, member, faults } = await leftBy(record);
      sam.updates.length = 0;
      marks.unreadable = fault === "cannot be read";
      faults.open = fault === "cannot be opened";
      faults.save = fault === "cannot be written";
      await expect(member.join("held-link", "Sam")).rejects.toMatchObject({ code: "unavailable" });
      expect(sam.state()).toBe("refused");
      await expect(member.request(share, "files", { tree, cursor: null })).rejects.toMatchObject({ code: "unavailable" });
      member.close();

      marks.unreadable = faults.open = faults.save = false;
      const before = sam.reached.leaving;
      const later = sam.make();
      // Not awaited: the leave is never answered here.
      void later.resumeAll();
      await until(() => sam.reached.leaving > before || sam.state() === "connected");
      expect(sam.reached.leaving).toBeGreaterThan(before);
      expect(await later.shares()).toEqual([{ share, connected: false, leaving: true }]);
      expect(sam.reached.again).toBe(0);
    }, 30_000);

  it("joins for as long as the app runs when the save fails and no leave is written down", async () => {
    const sam = computer("Sam", { onSave: () => { throw new Error("No room"); } });
    const member = sam.make();
    await sam.join(member);
    expect(sam.reasons()).toContain("unsaved");
    expect(await member.request(share, "files", { tree, cursor: null })).toMatchObject({ type: "files" });
  }, 30_000);

  it("lists a temporary membership without the return link and can leave it", async () => {
    let fail = true;
    const sam = computer("Sam", { onSave: () => { if (fail) throw new Error("No room"); } });
    const member = sam.make();
    await sam.join(member);
    expect(await member.shares()).toEqual([{ share, connected: true, unsaved: true }]);
    expect(await member.request(share, "files", { tree, cursor: null })).toMatchObject({ type: "files" });
    member.disconnect(share);
    expect(await member.shares()).toEqual([{ share, connected: false, unsaved: true }]);
    await member.connect(share);
    expect(await member.shares()).toEqual([{ share, connected: true, unsaved: true }]);
    fail = false;
    await member.leave(share);
    await until(() => sam.state() === "left");
    expect(await member.shares()).toEqual([]);
    expect(await actorFor(share, devices.get("Sam")!)).toBeUndefined();
    member.close();
    const next = sam.make();
    await next.resumeAll();
    expect(await next.shares()).toEqual([]);
  });

  it("never resumes a temporary membership on the next launch", async () => {
    const sam = computer("Sam", { onSave: () => { throw new Error("No room"); } });
    const member = sam.make();
    await sam.join(member);
    expect(await member.shares()).toEqual([{ share, connected: true, unsaved: true }]);
    member.close();
    const next = sam.make();
    await next.resumeAll();
    expect(await next.shares()).toEqual([]);
    expect(sam.reached.again).toBe(0);
  });

  it("lists a temporary replacement once without inheriting the previous membership’s leave", async () => {
    const { sam, breaks } = await leftUnrecorded();
    await owner("revoke", { member: (await actorFor(share, devices.get("Sam")!))!.member });
    breaks();
    const member = sam.make();
    await sam.join(member);
    expect(await member.shares()).toEqual([{ share, connected: true, unsaved: true }]);
    expect(await member.request(share, "files", { tree, cursor: null })).toMatchObject({ type: "files" });
    member.close();
    const next = sam.make();
    expect(await next.shares()).toEqual([{ share, connected: false, leaving: true }]);
  });

  it("shows one durable membership when a temporary join is saved on rejoin", async () => {
    let fail = true;
    const sam = computer("Sam", { onSave: () => { if (fail) throw new Error("No room"); } });
    const member = sam.make();
    await sam.join(member);
    expect(await member.shares()).toEqual([{ share, connected: true, unsaved: true }]);
    fail = false;
    await member.join("held-link", "Sam");
    expect(await member.shares()).toEqual([{ share, connected: true }]);
    member.close();
    await startsConnected(sam);
  });

  it.each(["cannot be read", "cannot be written"])(
    "keeps a leave whose save fails during a rejoin, when the list then %s", async (fault) => {
      const faults = { save: false };
      const sam = computer("Sam", {
        onSave: () => { if (faults.save) throw new Error("No room"); },
        depart: () => new Promise(() => {}),
      });
      const member = sam.make();
      await sam.join(member);
      let fail!: (error: Error) => void;
      marks.hold = new Promise<void>((_, reject) => { fail = reject; });
      const leaving = member.leave(share);
      leaving.catch(() => {});
      await until(() => !marks.hold);
      const joining = member.join("held-link", "Sam");
      joining.catch(() => {});
      await until(() => sam.admissions.count === 2);
      await sleep(20);
      marks.unreadable = fault === "cannot be read";
      faults.save = fault === "cannot be written";
      fail(new Error("No room"));
      await expect(leaving).rejects.toThrow("No room");
      await expect(joining).rejects.toMatchObject({ code: "unavailable" });
      member.close();

      marks.unreadable = faults.save = false;
      const later = sam.make();
      void later.resumeAll();
      await until(() => sam.reached.leaving > 0 || sam.state() === "connected");
      expect(sam.reached.leaving).toBeGreaterThan(0);
      expect(sam.reached.again).toBe(0);
    }, 30_000);

  it("keeps a leave written down that is asked for while a rejoin is being saved", async () => {
    const { sam, member, faults } = await leftBy("its mark");
    const written = async () => (await readdir(join(dir, "Sam"))).filter((name) => name.includes(".left-")).length;
    let save!: () => void;
    let fail!: (error: Error) => void;
    marks.hold = new Promise<void>((resolve) => { save = resolve; });
    const joining = member.join("held-link", "Sam");
    await until(() => !marks.hold);
    // Its own save waits behind the rejoin's.
    marks.hold = new Promise<void>((_, reject) => { fail = reject; });
    const leaving = member.leave(share);
    leaving.catch(() => {});
    save();
    expect(await joining).toBe(share);
    // Not for a moment without it.
    expect(await written()).toBe(1);
    await until(() => !marks.hold);
    fail(new Error("No room"));
    await expect(leaving).rejects.toThrow("No room");
    expect(await written()).toBe(1);
    expect(faults.save).toBe(false);
  }, 30_000);

  it.each(["fails", "succeeds"])(
    "sends no leave for a membership joined again while the leave was being saved, when that save %s", async (how) => {
      const sam = computer("Sam");
      const member = sam.make();
      await sam.join(member);
      let release!: () => void;
      let fail!: (error: Error) => void;
      marks.hold = new Promise<void>((resolve, reject) => { [release, fail] = [resolve, reject]; });
      const leaving = member.leave(share);
      leaving.catch(() => {});
      await until(() => !marks.hold);
      const joining = member.join("held-link", "Sam");
      await until(() => sam.admissions.count === 2);
      await sleep(20);
      if (how === "fails") fail(new Error("No room"));
      else release();
      if (how === "fails") await expect(leaving).rejects.toThrow("No room");
      else await leaving;
      expect(await joining).toBe(share);
      await sleep(200);
      expect(sam.reached.leaving).toBe(0);
      expect(await member.shares()).toEqual([{ share, connected: true }]);
      member.close();
      await startsConnected(sam);
      expect(await readdir(join(dir, "Sam"))).toEqual(["shares.sealed"]);
    }, 30_000);

  it("asks the host again for AI access and never replays a previous answer", async () => {
    let allowed = true;
    standIn = (_actor, channel) => {
      const pipe = teamPipe(channel, {
        message: async (value) => {
          const { request, action } = value as Json;
          const envelope = { version: 1, share, request };
          await pipe.send(action === "aiAccess"
            ? { ...envelope, type: "aiAccess", body: { member: "sam", allowed, catalogs: [] } }
            : { ...envelope, type: "accepted", body: { seq: 0, run: null } });
        },
      });
      return () => {};
    };
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    const read = () => member.request(share, "aiAccess", {}, "same-read");
    expect(await read()).toMatchObject({ type: "aiAccess", body: { allowed: true } });
    allowed = false;
    expect(await read()).toMatchObject({ type: "aiAccess", body: { allowed: false } });
    sam.updates.length = 0;
    await member.replay(share);
    expect(sam.updates).not.toContainEqual(expect.objectContaining({
      type: "message", message: expect.objectContaining({ type: "aiAccess" }),
    }));
  }, 30_000);

  it("tells a page loaded again what still waits for this member, and not what has ended", async () => {
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    const id = (await actorFor(share, devices.get("Sam")!))!.member;
    const waiting = TeamResponseSchema.parse({
      version: 1, share, request: "run-request", type: "permission",
      body: { run: "run-1", permission: "perm-1", tool: "Command", detail: "[\"ls\"]" },
    });
    const told = () => sam.updates.filter((u) => u.type === "message" && "type" in u.message &&
      u.message.type === "permission").map((u) => (u as { message: unknown }).message);

    const withdraw = question(share, id, waiting);
    await until(() => told().length);
    sam.updates.length = 0;
    await member.replay(share);
    expect(told()).toEqual([waiting]);

    withdraw();
    sam.updates.length = 0;
    await member.replay(share);
    expect(told()).toEqual([]);
  }, 30_000);

  it("goes on when more live events arrive ahead of their turn than it keeps", async () => {
    const total = 5_600;
    standIn = (_actor, channel) => {
      const pipe = teamPipe(channel, {
        message: async (value) => {
          const { request, body } = value as { request: string; body: Json };
          const event = (seq: number) => void pipe.send({
            version: 1, share, request: `e-${seq}`, seq, type: "state", body: { of: "share", state: "ended" },
          }).catch(() => {});
          const reply = (seq: number) =>
            pipe.send({ version: 1, share, request, type: "accepted", body: { seq, run: null } });
          if (body["of"] !== "events") return void await reply(0);
          const after = body["after"] as number;
          // What happens while the first page is on its way.
          if (after === 0) for (let seq = 2; seq <= total; seq++) event(seq);
          const upTo = Math.min(after + 500, total);
          for (let seq = after + 1; seq <= upTo; seq++) event(seq);
          await reply(upTo);
        },
      });
      return () => {};
    };
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    await vi.waitFor(() => expect(sam.events()).toHaveLength(total), { timeout: 15_000, interval: 100 });
    inOrder(1, sam.events());
  }, 30_000);

  it.each(["EIO", "EMFILE"])(
    "neither connects nor leaves while looking for a leave mark fails with %s, and goes on once it can",
    async (code) => {
      const sam = computer("Sam");
      const member = sam.make();
      await sam.join(member);
      member.close();

      marks.fails = code;
      const again = sam.make();
      await again.resumeAll();
      again.wake();
      await sleep(300);
      expect(sam.reached).toEqual({ again: 0, leaving: 0 });
      expect(await again.shares()).toEqual([{ share, connected: false }]);
      expect(await actorFor(share, devices.get("Sam")!)).toBeDefined();
      expect(vault.decryptString(await readFile(sam.file))).not.toContain("leaving");

      marks.fails = undefined;
      await until(() => sam.state() === "connected");
      expect(sam.reached.leaving).toBe(0);
    }, 30_000);

  it("connects to nothing that was given up while its leave mark was being looked for", async () => {
    const sam = computer("Sam");
    const member = sam.make();
    await sam.join(member);
    member.disconnect(share);
    marks.during = () => member.disconnect(share);
    await member.connect(share);
    await sleep(100);
    expect(marks.during).toBeUndefined();
    expect(sam.reached).toEqual({ again: 0, leaving: 0 });
    expect(sam.state()).toBe("stopped");
  }, 30_000);
});
