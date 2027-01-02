import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actorFor, createShare, closeTeam, removeMember, endShare } from "../team/roster.js";
import { approveInvite, cancelInvite, claimant, createInvite, enroll } from "../team/enrollment.js";
import { openTeam, TeamError, TeamSaveError, transact } from "../team/journal.js";
import type { Actor } from "@gomsoon/protocol";
import { generateRelayRouteSecret } from "@gomsoon/relay/route-auth";
import { startSignaling, type Signaling } from "@gomsoon/relay/signaling";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fingerprintOf, formatTeamLink, identityOf, linkKind, loadIdentity, parseTeamLink, prove, proven,
  type DeviceIdentity, type Role, type TeamLink, type Vault,
} from "./invite.js";
import {
  connectTeam, direct, readTeamConfig, startTeam, teamPeer, useTeamPeer,
  type JoinEvents, type TeamHost, type TeamPeer,
} from "./peer.js";
import {
  MAX_MESSAGE_BYTES, servePeer, type PeerCommand, type PeerEngine, type PeerEvent, type TeamChannel,
} from "./transport.js";
import { Network, page } from "./fake-page.test.support.js";

/** Run once, just before the host next asks who a device is: where another change to the roster can land. */
const meanwhile = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined }));
/** What goes wrong with the next leave: the record is not saved, or clearing up is not confirmed. */
const leaving = vi.hoisted(() => ({ fails: undefined as "save" | "cleanup" | undefined }));
vi.mock("../team/roster.js", async (original) => {
  const real = await original<typeof import("../team/roster.js")>();
  return {
    ...real,
    actorFor: async (share: string, device: string) => {
      const { run } = meanwhile;
      meanwhile.run = undefined;
      await run?.();
      return real.actorFor(share, device);
    },
    leave: async (actor: Parameters<typeof real.leave>[0]) => {
      const { fails } = leaving;
      leaving.fails = undefined;
      if (fails === "save") throw new TeamSaveError("failed", false);
      await real.leave(actor);
      if (fails === "cleanup") throw new TeamError("unavailable");
    },
  };
});

const ROUTE = `rt-${"a".repeat(52)}`;
const HOST = "0".repeat(64);
const SECRET = "s".repeat(43);
const invited = { route: ROUTE, share: "share-1", host: HOST, invite: "invite-1", secret: SECRET };
const returning = { route: ROUTE, share: "share-1", host: HOST, label: "label-1" };

const print = (byte: string) => Array.from({ length: 32 }, () => byte).join(":");
const describing = (...lines: string[]) => ["v=0", "s=-", ...lines, ""].join("\r\n");
const newIdentity = () => identityOf(generateKeyPairSync("ed25519").privateKey);

/** Stands in for the system's key store: it turns text into bytes that do not show it. */
const vault: Vault = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(Buffer.from(text).map((byte) => byte ^ 0x5a)),
  decryptString: (bytes) => Buffer.from(bytes.map((byte) => byte ^ 0x5a)).toString(),
};

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "gomsoon-peer-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("team links and routes", () => {
  it("refuses relay candidates", () => {
    expect(direct("relay")).toBe(false);
    expect(direct("host")).toBe(true);
    expect(linkKind("gomsoon://team#example")).toBe("team");
  });

  it("takes only host and reflexive routes as direct", () => {
    expect(["srflx", "prflx"].map(direct)).toEqual([true, true]);
    expect(["", "RELAY", "unknown"].map(direct)).toEqual([false, false, false]);
  });

  it("leaves pairing links and other addresses to the personal path", () => {
    for (const url of [
      "gomsoon://pair#offer=abc", "gomsoon://teams#x", "https://team/#x", "gomsoon:team", "not a link", "",
    ]) {
      expect(linkKind(url), url).toBe("other");
    }
  });

  it("reads back the two forms of a team link", () => {
    expect(parseTeamLink(formatTeamLink(invited))).toEqual(invited);
    expect(parseTeamLink(formatTeamLink(returning))).toEqual(returning);
    expect(linkKind(formatTeamLink(invited))).toBe("team");
    // Everything is after the #, which is never sent to a server.
    expect(formatTeamLink(invited).split("#")[0]).toBe("gomsoon://team");
  });

  it("refuses a link that is incomplete, repeats or adds a field, or holds a bad one", () => {
    const good = formatTeamLink(invited);
    for (const bad of [
      good.replace(/&secret=[^&]+/, ""),
      `${good}&label=label-1`,
      formatTeamLink(returning).replace("label=", "member="),
      `${good}&share=other`,
      `${good}&signaling=wss://example.invalid`,
      good.replace(ROUTE, "my-route"),
      good.replace(HOST, "beef"),
      good.replace(SECRET, "short"),
      good.replace("share-1", "../share"),
      good.replace("team#", "team?q=1#"),
      good.replace("v=1", "v=2"),
      "gomsoon://team#example",
    ]) {
      expect(parseTeamLink(bad), bad).toBeUndefined();
    }
  });
});

describe("team configuration", () => {
  it("is off unless a setup server is written out", () => {
    expect(readTeamConfig({})).toBeUndefined();
    expect(readTeamConfig({ GOMSOON_TEAM_STUN_URLS: "stun:stun.example.invalid" })).toBeUndefined();
  });

  it("takes a secure or loopback setup server and STUN addresses", () => {
    expect(readTeamConfig({
      GOMSOON_TEAM_SIGNALING_URL: "wss://setup.example.invalid/signal",
      GOMSOON_TEAM_STUN_URLS: "stun:stun.example.invalid:3478, stun:other.example.invalid",
    })).toEqual({
      signaling: "wss://setup.example.invalid/signal",
      stun: ["stun:stun.example.invalid:3478", "stun:other.example.invalid"],
    });
    expect(readTeamConfig({ GOMSOON_TEAM_SIGNALING_URL: "ws://127.0.0.1:9000/signal" }))
      .toEqual({ signaling: "ws://127.0.0.1:9000/signal", stun: [] });
  });

  it("refuses a plain remote setup server and any TURN address", () => {
    expect(() => readTeamConfig({ GOMSOON_TEAM_SIGNALING_URL: "ws://setup.example.invalid/signal" })).toThrow();
    expect(() => readTeamConfig({ GOMSOON_TEAM_SIGNALING_URL: "https://setup.example.invalid" })).toThrow();
    for (const stun of ["turn:relay.example.invalid", "turns:relay.example.invalid", "stun:a.invalid,turn:b.invalid"]) {
      expect(() => readTeamConfig({
        GOMSOON_TEAM_SIGNALING_URL: "wss://setup.example.invalid/signal", GOMSOON_TEAM_STUN_URLS: stun,
      }), stun).toThrow();
    }
  });
});

describe("device identity", () => {
  it("reads the one fingerprint of a description, and none from two", () => {
    expect(fingerprintOf(describing(`a=fingerprint:sha-256 ${print("AB")}`))).toBe(print("AB"));
    expect(fingerprintOf(describing())).toBeUndefined();
    expect(fingerprintOf(describing(
      `a=fingerprint:sha-256 ${print("AB")}`, `a=fingerprint:sha-256 ${print("CD")}`,
    ))).toBeUndefined();
    expect(fingerprintOf(describing(
      `a=fingerprint:sha-256 ${print("AB")}`, `a=fingerprint:sha-1 ${print("CD")}`,
    ))).toBeUndefined();
  });

  it("proves a device only for the role, share and connection it signed", () => {
    const device = newIdentity();
    const own = print("AB");
    const other = print("CD");
    const proof = prove(device, "guest", "share-1", own, other);
    expect(proven(device.key, proof, "guest", "share-1", own, other)).toBe(device.id);
    expect(device.id).toMatch(/^[0-9a-f]{64}$/);
    const others: [Role, string, string, string][] = [
      ["host", "share-1", own, other],
      ["guest", "share-2", own, other],
      ["guest", "share-1", print("EE"), other],
      ["guest", "share-1", own, print("EE")],
      ["guest", "share-1", other, own],
    ];
    for (const changed of others) {
      expect(proven(device.key, proof, ...changed), changed.join()).toBeUndefined();
    }
    expect(proven(newIdentity().key, proof, "guest", "share-1", own, other)).toBeUndefined();
    expect(proven("nonsense", proof, "guest", "share-1", own, other)).toBeUndefined();
  });

  it("keeps one device key, sealed by the key store", async () => {
    const file = join(dir, "team", "device.key");
    const first = await loadIdentity(file, vault);
    expect((await loadIdentity(file, vault)).id).toBe(first.id);
    expect((await readFile(file)).toString()).not.toContain("PRIVATE KEY");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("writes no key at all without a key store", async () => {
    const file = join(dir, "team", "device.key");
    await expect(loadIdentity(file, { ...vault, isEncryptionAvailable: () => false })).rejects.toThrow();
    await expect(stat(file)).rejects.toThrow();
  });

  it("does not replace a key it cannot open", async () => {
    const file = join(dir, "team", "device.key");
    await loadIdentity(file, vault);
    const before = await readFile(file);
    await expect(loadIdentity(file, { ...vault, decryptString: () => "damaged" })).rejects.toThrow();
    expect(await readFile(file)).toEqual(before);
  });
});

interface Admitted { actor: Actor; channel: TeamChannel; closed: AbortSignal; frames: string[] }

describe("team connections", () => {
  let net: Network;
  let server: Signaling;
  let signaling: string;
  let owner: Actor;
  let hostIdentity: DeviceIdentity;
  let host: TeamHost;
  let hostPage: ReturnType<typeof page>;
  let members: Admitted[];
  let channels: TeamChannel[];
  const share = "share-1";

  const start = (port = 0) => startSignaling(port, { connections: 50, perMinute: 500 });

  function device(identity = newIdentity(), through = page(net)) {
    const peer: TeamPeer = teamPeer({
      signaling, stun: [], identity: async () => identity, engine: async () => through.engine,
      setupMs: 1_000, statusMs: 20, retryMs: 20,
    });
    return { peer, identity, page: through };
  }

  beforeEach(async () => {
    openTeam(dir);
    net = new Network();
    server = await start();
    signaling = `ws://127.0.0.1:${server.port}/signal`;
    hostIdentity = newIdentity();
    owner = await createShare(share, { project: "project-1", device: hostIdentity.id, name: "Owner" });
    const hosting = device(hostIdentity);
    hostPage = hosting.page;
    members = [];
    channels = [];
    host = hosting.peer.host({
      routeSecret: generateRelayRouteSecret(),
      onMember: (actor, channel, closed) => {
        const admitted = { actor, channel, closed, frames: [] as string[] };
        channel.onFrame((data) => admitted.frames.push(Buffer.from(data).toString()));
        channel.send(Buffer.from("welcome"));
        members.push(admitted);
      },
    });
    await host.ready();
  });

  afterEach(async () => {
    for (const channel of channels) channel.close();
    host.close();
    await server.close();
    await closeTeam();
    useTeamPeer(undefined);
    vi.restoreAllMocks();
  });

  async function invite() {
    const created = await createInvite(owner);
    return { ...created, url: await host.link(share, created.invite, created.secret) };
  }

  /** A connection attempt and what it has been told so far. */
  function attempt(peer: TeamPeer, url: string, events: JoinEvents = {}) {
    const stop = new AbortController();
    const told = { code: "", link: "", closed: false, error: undefined as unknown };
    const done = peer.connect(url, stop.signal, {
      name: "Guest",
      ...events,
      onCode: (code) => { told.code = code; },
      onJoined: (link) => { told.link = link; },
      onClose: () => { told.closed = true; },
    }).then((channel) => {
      channels.push(channel);
      return channel;
    });
    done.catch((error: unknown) => { told.error = error; });
    return { done, told, stop };
  }

  async function approve(inviteId: string, code: string) {
    const waiting = await claimant(owner, inviteId);
    expect(waiting.code).toBe(code);
    await approveInvite(owner, inviteId, waiting.device);
  }

  /** The host has its channel a moment after the guest has its own. */
  const admitted = (count: number) => vi.waitFor(() => expect(members).toHaveLength(count));

  async function admit(guest = device()) {
    const issued = await invite();
    const joining = attempt(guest.peer, issued.url);
    await vi.waitFor(() => expect(joining.told.code).toMatch(/^\d{6}$/));
    const before = members.length;
    await approve(issued.invite, joining.told.code);
    const channel = await joining.done;
    await admitted(before + 1);
    return { ...joining, channel, guest, issued };
  }

  const listen = (channel: TeamChannel) => {
    const frames: string[] = [];
    channel.onFrame((data) => frames.push(Buffer.from(data).toString()));
    return frames;
  };
  const opened = () => hostPage.commands.filter((command) => command.op === "open").length;
  const carried = () => net.carried.map((frame) => frame.toString()).join("\n");

  it("admits a guest only after the owner approves the number, then carries frames both ways", async () => {
    const issued = await invite();
    const guest = device();
    const joining = attempt(guest.peer, issued.url);
    await vi.waitFor(() => expect(joining.told.code).toMatch(/^\d{6}$/));
    expect(members).toHaveLength(0);
    expect(carried()).not.toContain("welcome");
    expect(carried()).not.toContain("project-1");

    await approve(issued.invite, joining.told.code);
    const channel = await joining.done;
    // Sent by the host before the guest had anyone listening.
    const frames = listen(channel);
    await vi.waitFor(() => expect(frames).toEqual(["welcome"]));
    channel.send(Buffer.from("hello"));
    await vi.waitFor(() => expect(members[0]!.frames).toEqual(["hello"]));
    expect(members[0]!.actor).toMatchObject({ share, role: "member" });
  });

  it("lets a member come back with a link that holds no secret and no public ID", async () => {
    const sent = vi.spyOn(WebSocket.prototype, "send");
    const first = await admit();
    const { member } = members[0]!.actor;
    const link = parseTeamLink(first.told.link)!;
    expect(link).toEqual({ route: expect.any(String), share, host: hostIdentity.id, label: expect.any(String) });
    expect(first.told.link).not.toContain(first.issued.secret);
    expect(first.told.link).not.toContain(member);
    first.channel.close();
    await vi.waitFor(() => expect(members[0]!.closed.aborted).toBe(true));

    const again = attempt(first.guest.peer, first.told.link);
    const channel = await again.done;
    channel.send(Buffer.from("back"));
    await vi.waitFor(() => expect(members[1]!.frames).toEqual(["back"]));
    const told = sent.mock.calls.map(([message]) => String(message)).join("\n");
    expect(told).toContain((link as { label: string }).label);
    expect(told).not.toContain(member);
  });

  /** A return link with whatever someone might put in the label's place. */
  const labelled = (link: string, label: string) => formatTeamLink({ ...parseTeamLink(link)!, label } as TeamLink);
  const labelIn = (link: string) => (parseTeamLink(link) as { label: string }).label;
  const unanswered = async (url: string, guest = device()) => {
    const before = opened();
    await expect(attempt(guest.peer, url).done).rejects.toMatchObject({ reason: "unanswered" });
    expect(opened()).toBe(before);
  };

  it("answers no returning peer that names a public ID in place of its label", async () => {
    const first = await admit();
    // What a former member or an onlooker can know: the member's ID, and the invite the link once carried.
    for (const known of [members[0]!.actor.member, first.issued.invite, first.guest.identity.id]) {
      await unanswered(labelled(first.told.link, known));
    }
  });

  it("gives each membership a label of its own, and answers only the current one", async () => {
    const first = await admit();
    const second = await admit();
    expect(labelIn(second.told.link)).not.toBe(labelIn(first.told.link));
    first.channel.close();
    const again = attempt(first.guest.peer, first.told.link);
    await again.done;
    expect(again.told.link).toBe(first.told.link);
    await admitted(3);

    await removeMember(owner, members[0]!.actor.member);
    const rejoined = await admit(device(first.guest.identity, first.guest.page));
    expect(labelIn(rejoined.told.link)).not.toBe(labelIn(first.told.link));
    await unanswered(first.told.link, first.guest);
    // The other membership is untouched.
    await attempt(second.guest.peer, second.told.link).done;
  });

  it("answers no label on the owner's record", async () => {
    const first = await admit();
    await transact(share, (state) => {
      state.members.find((member) => member.role === "owner")!.returnLabel = "owner-label";
    });
    await unanswered(labelled(first.told.link, "owner-label"));
  });

  it("cuts a removed member off at once and never answers them again", async () => {
    const first = await admit();
    const frames = listen(first.channel);
    await vi.waitFor(() => expect(frames).toEqual(["welcome"]));
    await removeMember(owner, members[0]!.actor.member);
    members[0]!.channel.send(Buffer.from("after removal"));
    first.channel.send(Buffer.from("from the removed"));
    await vi.waitFor(() => expect(first.told.closed).toBe(true));
    expect(members[0]!.closed.aborted).toBe(true);
    expect(frames).toEqual(["welcome"]);
    expect(members[0]!.frames).toEqual([]);

    const before = opened();
    await expect(attempt(first.guest.peer, first.told.link).done).rejects.toMatchObject({ reason: "unanswered" });
    expect(opened()).toBe(before);
    expect(members).toHaveLength(1);
  });

  it("takes a leave from the member's own device alone, and opens no team data for it", async () => {
    const first = await admit();
    first.channel.close();
    const stop = new AbortController().signal;
    const still = () => actorFor(share, first.guest.identity.id);

    await expect(device().peer.depart(first.told.link, stop)).rejects.toMatchObject({ reason: "refused" });
    await expect(first.guest.peer.depart(first.issued.url, stop)).rejects.toMatchObject({ reason: "invalid" });
    expect(await still()).toBeDefined();

    await expect(first.guest.peer.depart(first.told.link, stop)).resolves.toEqual({ cleared: true });
    expect(await still()).toBeUndefined();
    expect(members).toHaveLength(1);
    // A second try is met with silence, like any label that no member holds.
    await expect(first.guest.peer.depart(first.told.link, stop)).rejects.toMatchObject({ reason: "unanswered" });
  });

  it("says a member has left only once that is saved, and says when clearing up is not confirmed", async () => {
    const first = await admit();
    first.channel.close();
    const stop = new AbortController().signal;

    leaving.fails = "save";
    await expect(first.guest.peer.depart(first.told.link, stop)).rejects.toMatchObject({ reason: "closed" });
    expect(await actorFor(share, first.guest.identity.id)).toBeDefined();

    leaving.fails = "cleanup";
    await expect(first.guest.peer.depart(first.told.link, stop)).resolves.toEqual({ cleared: false });
    expect(await actorFor(share, first.guest.identity.id)).toBeUndefined();
  });

  it("does not answer a link that is unknown, cancelled or of an ended share", async () => {
    const issued = await invite();
    const unknown = formatTeamLink({ ...parseTeamLink(issued.url)!, invite: "not-an-invite", secret: issued.secret });
    await cancelInvite(owner, issued.invite);
    for (const url of [unknown, issued.url]) {
      await expect(attempt(device().peer, url).done).rejects.toMatchObject({ reason: "unanswered" });
    }
    const ended = await invite();
    await endShare(owner);
    await expect(attempt(device().peer, ended.url).done).rejects.toMatchObject({ reason: "unanswered" });
    expect(opened()).toBe(0);
  });

  it("lets no join message through as team data when the admission arrives late", async () => {
    const issued = await invite();
    const through = page(net);
    // The guest hears of its admission, and of all that follows, late. It goes on asking meanwhile.
    let held: PeerEvent[] | undefined;
    const late = device(newIdentity(), {
      ...through,
      engine: {
        ...through.engine,
        onEvent: (listener) => through.engine.onEvent((event) => {
          if (held) return void held.push(event);
          if (event.ev !== "frame" || !Buffer.from(event.data).toString().includes('"t":"member"')) {
            return listener(event);
          }
          held = [event];
          setTimeout(() => {
            for (const next of held!) listener(next);
            held = undefined;
          }, 150);
        }),
      },
    });
    const joining = attempt(late.peer, issued.url);
    await vi.waitFor(() => expect(joining.told.code).not.toBe(""));
    await approve(issued.invite, joining.told.code);
    const channel = await joining.done;
    channel.send(Buffer.from("first"));
    await vi.waitFor(() => expect(members[0]?.frames).toContain("first"));
    expect(members[0]!.frames).toEqual(["first"]);
  });

  it("refuses a second device with a link that another device claimed", async () => {
    const issued = await invite();
    const first = attempt(device().peer, issued.url);
    await vi.waitFor(() => expect(first.told.code).not.toBe(""));
    await expect(attempt(device().peer, issued.url).done).rejects.toMatchObject({ reason: "refused" });
    expect(members).toHaveLength(0);
    first.stop.abort();
  });

  it("refuses a wrong secret for a real invite", async () => {
    const issued = await invite();
    const url = issued.url.replace(issued.secret, "w".repeat(43));
    await expect(attempt(device().peer, url).done).rejects.toMatchObject({ reason: "refused" });
    await expect(claimant(owner, issued.invite)).rejects.toThrow("not_found");
  });

  it("admits no other device, member or not, that holds a member's return link", async () => {
    const first = await admit();
    const second = await admit();
    for (const other of [device(), second.guest]) {
      await expect(attempt(other.peer, first.told.link).done).rejects.toMatchObject({ reason: "refused" });
    }
    expect(members).toHaveLength(2);
  });

  it("admits a guest that was approved while it was away", async () => {
    const issued = await invite();
    const guest = device();
    const first = attempt(guest.peer, issued.url);
    await vi.waitFor(() => expect(first.told.code).not.toBe(""));
    first.stop.abort();
    await expect(first.done).rejects.toMatchObject({ name: "AbortError" });
    await approve(issued.invite, first.told.code);
    await attempt(guest.peer, issued.url).done;
    await admitted(1);
  });

  it.each(["while it waits", "while it was away"])(
    "hands no connection to a later membership of the same device, when approved %s", async (when) => {
      const issued = await invite();
      const guest = device();
      const claiming = attempt(guest.peer, issued.url);
      await vi.waitFor(() => expect(claiming.told.code).not.toBe(""));
      if (when === "while it was away") {
        claiming.stop.abort();
        await expect(claiming.done).rejects.toMatchObject({ name: "AbortError" });
        await vi.waitFor(() =>
          expect(net.connections.every((connection) => connection.state === "closed")).toBe(true),
        );
      }
      // Between the look at the invite and the look at the device: removed, and approved anew on another link.
      meanwhile.run = async () => {
        await removeMember(owner, (await actorFor(share, guest.identity.id))!.member);
        const next = await createInvite(owner);
        await enroll(share, next.invite, guest.identity.id, "Guest", next.secret);
        await approveInvite(owner, next.invite, guest.identity.id);
      };
      await approve(issued.invite, claiming.told.code);
      const joining = when === "while it waits" ? claiming : attempt(guest.peer, issued.url);
      await expect(joining.done).rejects.toMatchObject({ reason: "refused" });
      expect(meanwhile.run).toBeUndefined();
      expect(members).toHaveLength(0);
    });

  it.each(["waits for approval", "has been refused"])(
    "tells a guest that %s nothing of the workspace, whatever it asks", async (when) => {
      // A workspace whose every private word is marked, with someone already in it.
      const marked = await createShare("share-2", {
        project: "SECRET-MARKER-project", device: hostIdentity.id, name: "SECRET-MARKER-owner",
      });
      const earlier = await createInvite(marked);
      await enroll("share-2", earlier.invite, "SECRET-MARKER-device", "SECRET-MARKER-member", earlier.secret);
      await approveInvite(marked, earlier.invite, "SECRET-MARKER-device");
      const issued = await createInvite(marked);
      const url = await host.link("share-2", issued.invite, issued.secret);

      const guest = device();
      /** Every message the host sent this guest, as its page took it. */
      const heard: Record<string, unknown>[] = [];
      guest.page.engine.onEvent((event) => {
        if (event.ev === "frame") heard.push(JSON.parse(Buffer.from(event.data).toString()));
      });
      const joining = attempt(guest.peer, url);
      await vi.waitFor(() => expect(joining.told.code).toMatch(/^\d{6}$/));
      if (when === "has been refused") {
        await cancelInvite(marked, issued.invite);
        await expect(joining.done).rejects.toMatchObject({ reason: "refused" });
      }

      // A guest that does not keep to the handshake, and asks as a member would.
      const id = guest.page.commands.flatMap((command) => command.op === "open" ? [command.id] : [])[0]!;
      for (const [action, body] of [
        ["history", { of: "events", after: 0, limit: 500 }], ["history", { of: "pending" }],
        ["files", { tree: "tree-1", cursor: null }], ["download", { tree: "tree-1", path: "app.ts" }],
      ] as const) {
        guest.page.engine.send({ op: "send", id, data: Buffer.from(JSON.stringify(
          { version: 1, share: "share-2", request: "asked-anyway", action, body })) });
      }
      await expect(joining.done).rejects.toMatchObject({ reason: "refused" });
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The handshake's own messages, field for field, and no event, answer or error of the team's.
      const fields: Record<string, string[]> = { host: ["key", "proof", "t"], pending: ["code", "t"], refused: ["t"] };
      for (const message of heard) expect(Object.keys(message).sort()).toEqual(fields[String(message["t"])]);
      expect(heard.map((message) => message["t"])).toEqual(expect.arrayContaining(["host", "pending", "refused"]));
      expect(carried()).not.toContain("SECRET-MARKER");
      expect(String(joining.told.error)).not.toContain("SECRET-MARKER");
      expect(joining.told.link).toBe("");
      expect(members).toHaveLength(0);
    });

  it("tells a guest the owner refused", async () => {
    const issued = await invite();
    const joining = attempt(device().peer, issued.url);
    await vi.waitFor(() => expect(joining.told.code).not.toBe(""));
    await cancelInvite(owner, issued.invite);
    await expect(joining.done).rejects.toMatchObject({ reason: "refused" });
  });

  it("sends no secret to a host other than the one the link names", async () => {
    const issued = await invite();
    const url = issued.url.replace(hostIdentity.id, newIdentity().id);
    await expect(attempt(device().peer, url).done).rejects.toMatchObject({ reason: "wrong_device" });
    expect(carried()).not.toContain(issued.secret);
    expect(members).toHaveLength(0);
  });

  it("sends no secret through someone who sits between the two certificates", async () => {
    const issued = await invite();
    net.between = Array.from({ length: 32 }, () => "EE").join(":");
    // A setup server in the middle shows each side its own certificate, and passes frames on.
    const Real = WebSocket;
    vi.stubGlobal("WebSocket", class extends Real {
      set onmessage(handler: ((event: { data: string }) => void) | null) {
        super.onmessage = handler && ((event) =>
          handler({ data: String(event.data).replace(/(sha-256 )[0-9A-F:]+/, `$1${net.between}`) }));
      }
    });
    try {
      // The host waits again, so that its messages are tampered with too.
      host.reconnectNow();
      await host.ready();
      await expect(attempt(device().peer, issued.url).done).rejects.toMatchObject({ reason: "wrong_device" });
      expect(carried()).toContain('"t":"host"');
      expect(carried()).not.toContain(issued.secret);
      expect(members).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses no relayed route", async () => {
    const issued = await invite();
    net.route = ["host", "relay"];
    await expect(attempt(device().peer, issued.url).done).rejects.toMatchObject({ reason: "relay" });
    expect(carried()).not.toContain(issued.secret);
    expect(members).toHaveLength(0);
  });

  it("closes a connection whose route becomes a relayed one", async () => {
    const first = await admit();
    net.reroute("relay");
    await vi.waitFor(() => expect(first.told.closed).toBe(true));
    expect(members[0]!.closed.aborted).toBe(true);
  });

  it("reports a failed direct connection and opens nothing but the setup connection", async () => {
    const issued = await invite();
    net.blocked = true;
    const sockets: string[] = [];
    const Real = WebSocket;
    vi.stubGlobal("WebSocket", class extends Real {
      constructor(url: string) {
        super(url);
        sockets.push(url);
      }
    });
    try {
      await expect(attempt(device().peer, issued.url).done).rejects.toMatchObject({ reason: "direct_failed" });
      expect(sockets).toEqual([signaling]);
      expect(net.carried).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("puts neither the secret nor the name on the setup server, and logs nothing", async () => {
    const sent = vi.spyOn(WebSocket.prototype, "send");
    const logged = (["log", "info", "warn", "error", "debug"] as const)
      .map((level) => vi.spyOn(console, level));
    const first = await admit();
    const messages = sent.mock.calls.map(([message]) => String(message)).join("\n");
    expect(messages).toContain(first.issued.invite);
    expect(messages).not.toContain(first.issued.secret);
    expect(messages).not.toContain("Guest");
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
  });

  /** Lets `also` add to what the setup server says, after each of its messages. */
  function tamper(also: (data: string, deliver: (data: string) => void) => void) {
    const Real = WebSocket;
    vi.stubGlobal("WebSocket", class extends Real {
      set onmessage(handler: ((event: { data: string }) => void) | null) {
        super.onmessage = handler && ((event) => {
          handler({ data: String(event.data) });
          also(String(event.data), (data) => handler({ data }));
        });
      }
    });
  }

  it("shrugs off a setup server that sends nonsense", async () => {
    const nonsense = [
      "not json", "null", "7", '{"type":"signal"}', '{"type":"signal","peer":"p","signal":null}',
      '{"type":"signal","signal":{"kind":"offer"}}', '{"type":"peer"}',
      '{"type":"peer","peer":"p","share":7,"invite":{}}',
    ];
    tamper((_, deliver) => nonsense.forEach(deliver));
    try {
      host.reconnectNow();
      await host.ready();
      await admit();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits its usual time when told to retry without saying how long", async () => {
    const waits: number[] = [];
    tamper((data, deliver) => {
      if (data.includes('"waiting"') && waits.push(performance.now()) === 1) {
        deliver('{"type":"retry","retryAfterMs":"soon"}');
      }
    });
    try {
      host.reconnectNow();
      await vi.waitFor(() => expect(waits).toHaveLength(2));
      // The configured first wait is 20 ms.
      expect(waits[1]! - waits[0]!).toBeGreaterThanOrEqual(19);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("passes on no reason of the setup server's own making", async () => {
    tamper((data, deliver) => {
      if (data.includes('"joined"')) deliver('{"type":"retry","reason":"open https://example.invalid","retryAfterMs":1}');
    });
    try {
      const issued = await invite();
      await expect(attempt(device().peer, issued.url).done).rejects.toMatchObject({ reason: "signaling" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not answer a link whose time is up", async () => {
    const issued = await invite();
    const later = Date.now() + 24 * 60 * 60 * 1000 + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await expect(attempt(device().peer, issued.url).done).rejects.toMatchObject({ reason: "unanswered" });
    expect(opened()).toBe(0);
  });

  it("holds only so many guests that are not members, and takes another when one leaves", async () => {
    const issued = await invite();
    const guest = device();
    // The claimant's own link, opened again and again, while nobody approves.
    const held = Array.from({ length: 16 }, () => attempt(guest.peer, issued.url));
    await vi.waitFor(() => expect(held.every((one) => one.told.code !== "")).toBe(true), { timeout: 3_000 });
    await expect(attempt(guest.peer, issued.url).done).rejects.toMatchObject({ reason: "unanswered" });
    expect(opened()).toBe(16);
    held[0]!.stop.abort();
    await vi.waitFor(async () => {
      const next = attempt(guest.peer, issued.url);
      await vi.waitFor(() => expect(next.told.code).not.toBe(""), { timeout: 500 });
      next.stop.abort();
    }, { timeout: 4_000 });
    held.forEach((one) => one.stop.abort());
  });

  it("keeps a connection that is open when the setup server stops", async () => {
    const first = await admit();
    const frames = listen(first.channel);
    await server.close();
    first.channel.send(Buffer.from("still here"));
    members[0]!.channel.send(Buffer.from("and here"));
    await vi.waitFor(() => expect(members[0]!.frames).toEqual(["still here"]));
    await vi.waitFor(() => expect(frames).toEqual(["welcome", "and here"]));
    await expect(attempt(device().peer, first.issued.url).done).rejects.toMatchObject({ reason: "signaling" });
  });

  it("waits on the route again after the setup server restarts", async () => {
    const port = server.port;
    await server.close();
    server = await start(port);
    await vi.waitFor(async () => { await admit(); }, { timeout: 4_000, interval: 100 });
  });

  it("keeps reaching for the setup server for as long as it is down", async () => {
    const port = server.port;
    await server.close();
    // Long enough for several attempts that find nothing there.
    await new Promise((resolve) => setTimeout(resolve, 300));
    server = await start(port);
    await vi.waitFor(async () => { await admit(); }, { timeout: 4_000, interval: 100 });
  });

  it("waits again at once when the computer wakes", async () => {
    const sent = vi.spyOn(WebSocket.prototype, "send");
    host.reconnectNow();
    await vi.waitFor(() => expect(sent.mock.calls.map(([message]) => String(message)).join()).toContain('"wait"'));
    await host.ready();
    await admit();
  });

  /** What a wait has come to shortly, without waiting for it longer than that. */
  const outcome = (wait: Promise<void>) => Promise.race([
    wait.then(() => "ready", (error: { reason?: string }) => error.reason ?? "failed"),
    new Promise<string>((resolve) => setTimeout(resolve, 500, "pending")),
  ]);

  it("ends a wait that was under way when the computer woke, and keeps what is open", async () => {
    const first = await admit();
    host.reconnectNow();
    const before = host.ready();
    // Woken again before the setup server has answered.
    host.reconnectNow();
    expect(await Promise.all([outcome(before), outcome(host.ready())])).toEqual(["ready", "ready"]);
    first.channel.send(Buffer.from("still here"));
    await vi.waitFor(() => expect(members[0]!.frames).toEqual(["still here"]));
    expect(first.told.closed).toBe(false);
  });

  it("is not ready again until the setup server that dropped it has it back", async () => {
    const first = await admit();
    const port = server.port;
    await server.close();
    await vi.waitFor(async () => expect(await outcome(host.ready())).toBe("pending"), { timeout: 3_000 });
    const back = host.ready();
    first.channel.send(Buffer.from("still here"));
    await vi.waitFor(() => expect(members[0]!.frames).toEqual(["still here"]));
    server = await start(port);
    await expect(back).resolves.toBeUndefined();
  });

  it("ends every wait when the host is closed, and starts none after", async () => {
    host.reconnectNow();
    const pending = host.ready();
    host.close();
    expect(await outcome(pending)).toBe("unavailable");
    expect(await outcome(host.ready())).toBe("unavailable");
  });

  it("carries a message larger than one WebRTC message, up to a bound", async () => {
    const first = await admit();
    const large = Buffer.from(Array.from({ length: 700_000 }, (_, i) => String(i % 10)).join(""));
    first.channel.send(large);
    await vi.waitFor(() => expect(members[0]!.frames).toEqual([large.toString()]));
    const back = listen(first.channel);
    members[0]!.channel.send(large);
    await vi.waitFor(() => expect(back).toEqual(["welcome", large.toString()]));
    expect(() => first.channel.send(new Uint8Array(MAX_MESSAGE_BYTES + 1))).toThrow(RangeError);
  });

  /** Both ends have been told, and nothing is left open. */
  const bothClosed = async (guest: { told: { closed: boolean } }) => {
    await vi.waitFor(() => expect(guest.told.closed).toBe(true));
    await vi.waitFor(() => expect(members[0]!.closed.aborted).toBe(true));
  };
  const largest = (fill: number) => new Uint8Array(MAX_MESSAGE_BYTES).fill(fill);

  it("stays open for any number of the largest messages, each one acknowledged", async () => {
    const first = await admit();
    const sizes: number[] = [];
    members[0]!.channel.onFrame((data) => {
      sizes.push(data.byteLength);
      members[0]!.channel.send(data);
    });
    const back: number[] = [];
    first.channel.onFrame((data) => back.push(data.byteLength));
    for (let turn = 1; turn <= 5; turn += 1) {
      first.channel.send(largest(turn));
      // "welcome" is the first frame back.
      await vi.waitFor(() => expect(back).toHaveLength(turn + 1));
    }
    expect(sizes).toEqual(Array.from({ length: 5 }, () => MAX_MESSAGE_BYTES));
    expect(back.slice(1)).toEqual(sizes);
    expect(first.told.closed).toBe(false);
  });

  it.each(["guest", "host"])("closes, rather than queue without bound, when the %s does not wait", async (sender) => {
    const first = await admit();
    const received: number[] = [];
    const [from, to] = sender === "guest"
      ? [first.channel, members[0]!.channel] : [members[0]!.channel, first.channel];
    to.onFrame((data) => received.push(data.byteLength));
    for (let turn = 0; turn < 3; turn += 1) from.send(largest(turn));
    await bothClosed(first);
    expect(received.filter((size) => size === MAX_MESSAGE_BYTES).length).toBeLessThan(3);
  });

  it("closes a connection that sends one message past the bound, and hands none of it over", async () => {
    const first = await admit();
    // Put straight onto the data channel, as a changed copy of the other side could.
    const raw = net.connections.find((connection) => connection.offers)!.channel!;
    const piece = new Uint8Array(16 * 1024 + 1);
    for (let sent = 0; sent <= MAX_MESSAGE_BYTES; sent += piece.byteLength - 1) raw.send(piece);
    await bothClosed(first);
    expect(members[0]!.frames).toEqual([]);
  });

  it("closes a connection that nobody reads once too much has arrived", async () => {
    const first = await admit();
    members[0]!.channel.send(largest(1));
    members[0]!.channel.send(largest(2));
    await bothClosed(first);
  });

  it("closes when the data channel refuses a part of a message, so that nothing torn is left", async () => {
    const first = await admit();
    net.room = 3;
    first.channel.send(new Uint8Array(100_000));
    await bothClosed(first);
    expect(members[0]!.frames).toEqual([]);
  });

  it("gives up an attempt when asked, leaving no connection open", async () => {
    const issued = await invite();
    const joining = attempt(device().peer, issued.url);
    await vi.waitFor(() => expect(joining.told.code).not.toBe(""));
    joining.stop.abort();
    await expect(joining.done).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(net.connections.every((connection) => connection.state === "closed")).toBe(true));
  });

  it("connects with the configured device, and not at all without one", async () => {
    const issued = await invite();
    const stop = new AbortController().signal;
    await expect(connectTeam(issued.url, stop)).rejects.toMatchObject({ reason: "unavailable" });
    useTeamPeer(device().peer);
    await expect(connectTeam("gomsoon://team#example", stop)).rejects.toMatchObject({ reason: "invalid" });
    // Joining needs the name the owner is shown.
    await expect(connectTeam(issued.url, stop)).rejects.toMatchObject({ reason: "invalid" });
  });

  describe("in the app", () => {
    const team = (name: string, env = { GOMSOON_TEAM_SIGNALING_URL: signaling }, keys = vault) => {
      const through = page(net);
      const joined: Actor[] = [];
      const started = startTeam({
        env, folder: join(dir, name), vault: keys, engine: async () => through.engine,
        onMember: (actor) => joined.push(actor),
      });
      return { started: started!, joined };
    };

    it("does nothing at all without a configured setup server", () => {
      const untouched = { ...vault, isEncryptionAvailable: () => expect.unreachable() };
      const sent = vi.spyOn(WebSocket.prototype, "send");
      expect(startTeam({
        env: {}, folder: join(dir, "off"), vault: untouched, engine: () => expect.unreachable(), onMember: () => {},
      })).toBeUndefined();
      expect(sent).not.toHaveBeenCalled();
    });

    it("does not register an unused desktop before the first invite", async () => {
      const sent = vi.spyOn(WebSocket.prototype, "send");
      const started = startTeam({
        env: { GOMSOON_TEAM_SIGNALING_URL: signaling }, folder: join(dir, "idle"), vault,
        hasShares: async () => false, engine: async () => page(net).engine, onMember: () => {},
      })!;
      try {
        await started.hosting;
        expect(sent).not.toHaveBeenCalled();
        expect(await started.link(share, "invite-1", SECRET)).toContain("gomsoon://");
      } finally {
        started.close();
        sent.mockRestore();
      }
    });

    it("keeps its device and its route from one start to the next", async () => {
      const links: string[] = [];
      for (let start = 0; start < 2; start += 1) {
        const { started } = team("host");
        await started.hosting;
        links.push(await started.link(share, "invite-1", SECRET));
        started.close();
      }
      expect(links[1]).toBe(links[0]);
    });

    it("joins with the team link that was opened, and only with a team link", async () => {
      const hosting = team("host");
      const guest = team("guest");
      await hosting.started.hosting;
      // The roster knows the owner under the first host, so only its invite and channel are used here.
      const created = await createInvite(owner);
      const url = await hosting.started.link(share, created.invite, created.secret);
      const stop = new AbortController().signal;
      await expect(guest.started.join("", stop, { name: "Guest" })).rejects.toMatchObject({ reason: "invalid" });
      expect(guest.started.openLink("gomsoon://pair#offer=abc")).toBeUndefined();
      const agreed = guest.started.openLink(url)!;
      // Which link it is, and nothing that is in it.
      expect(url).not.toContain(agreed);
      expect(agreed).not.toContain(created.secret);
      // Neither a pairing link nor the same link again replaces it.
      expect(guest.started.openLink("gomsoon://pair#offer=abc")).toBeUndefined();
      expect(guest.started.openLink(url)).toBe(agreed);
      let code = "";
      const joining = guest.started.join(agreed, stop, { name: "Guest", onCode: (shown) => { code = shown; } });
      await vi.waitFor(() => expect(code).not.toBe(""));
      await approve(created.invite, code);
      channels.push(await joining);
      await vi.waitFor(() => expect(hosting.joined).toHaveLength(1));
      hosting.started.close();
      guest.started.close();
    });

    it("drops the link it held when a new team link cannot be read", async () => {
      const guest = team("guest");
      const sent = vi.spyOn(WebSocket.prototype, "send");
      const agreed = guest.started.openLink(formatTeamLink(invited))!;
      // Another invite, cut short on its way here.
      expect(guest.started.openLink(formatTeamLink({ ...invited, invite: "invite-2" }).slice(0, -20))).toBeUndefined();
      await expect(guest.started.join(agreed, new AbortController().signal, { name: "Guest" }))
        .rejects.toMatchObject({ reason: "invalid" });
      expect(sent.mock.calls.map(([message]) => String(message)).join()).not.toContain('"join"');
      guest.started.close();
    });

    it("asks again when another link has replaced the one agreed to", async () => {
      const guest = team("guest");
      const sent = vi.spyOn(WebSocket.prototype, "send");
      const joins = () => sent.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('"join"'));
      const agreed = guest.started.openLink(formatTeamLink(invited))!;
      const newer = guest.started.openLink(formatTeamLink({ ...invited, invite: "invite-2" }))!;
      expect(newer).not.toBe(agreed);
      const stop = new AbortController().signal;
      await expect(guest.started.join(agreed, stop, { name: "Guest" })).rejects.toMatchObject({ reason: "replaced" });
      expect(joins()).toEqual([]);
      // Agreed to anew, the newer link is the one that goes out.
      await expect(guest.started.join(newer, stop, { name: "Guest" })).rejects.toMatchObject({ reason: "host_offline" });
      expect(joins()).toEqual([expect.stringContaining('"invite":"invite-2"')]);
      guest.started.close();
    });

    it("stays off, writing nothing, without a key store", async () => {
      const { started } = team("locked", undefined, { ...vault, isEncryptionAvailable: () => false });
      await expect(started.hosting).rejects.toThrow();
      const agreed = started.openLink(formatTeamLink(invited))!;
      await expect(started.join(agreed, new AbortController().signal, { name: "Guest" }))
        .rejects.toMatchObject({ reason: "unavailable" });
      await expect(stat(join(dir, "locked"))).rejects.toThrow();
      started.close();
    });
  });
});
