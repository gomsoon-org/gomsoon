/**
 * One-shot requests across a restart, against the real daemon, journal and
 * sharing. No VM, account or provider is used, and only git is started.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Actor, TeamRequest, TeamResponse } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startDaemon, type RunningDaemon } from "../index.js";
import { canRunAI } from "./ai-access.js";
import { forgetTeamRequests, ownerDesk, perform, teamRequest } from "./commands.js";
import { allowDestination } from "./egress.js";
import { enroll } from "./enrollment.js";
import { committed, intend, transact } from "./journal.js";
import { actorFor } from "./roster.js";

vi.mock("./egress.js", async (original) => {
  const real = await original<typeof import("./egress.js")>();
  return { ...real, allowDestination: vi.fn(real.allowDestination) };
});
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

type Json = Record<string, any>;

let dir = "";
let project = "";
let tree = "";
let daemon: RunningDaemon;

const boot = () => startDaemon({
  homeDir: join(dir, "home"),
  autoDiscoverDefaultAccounts: false,
  notificationSender: { send: async () => ({ sent: true }) },
  accountRoots: { homeDir: join(dir, "userhome") },
  scannerRoots: { claudeDir: join(dir, "c"), codexDir: join(dir, "x"), geminiDir: join(dir, "g") },
  config: { host: "127.0.0.1", port: 0 },
});
const restart = async () => {
  await daemon.close();
  daemon = await boot();
};

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-ledger-")));
  project = join(dir, "project");
  await mkdir(project);
  await writeFile(join(project, "app.ts"), "one\n");
  await writeFile(join(project, ".gitignore"), "notes.local\n");
  await writeFile(join(project, "notes.local"), "kept back\n");
  const run = (...args: string[]) => promisify(execFile)("git", ["-C", project, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  await run("init", "-b", "main");
  await run("add", "-A");
  await run("-c", "user.name=Dev", "-c", "user.email=dev@example.com", "commit", "-m", "start");
  daemon = await boot();
  const added = await fetch(`http://127.0.0.1:${daemon.port}/api/workspaces`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: project }),
  });
  tree = ((await added.json()) as Json).workspace.id;
});

afterEach(async () => {
  await daemon.close();
  await rm(dir, { recursive: true, force: true });
  expect(refused).toEqual([]);
});

let asked = 0;
const message = (share: string, action: string, body: Json, request = `ledger-${++asked}`) =>
  ({ version: 1, share, request, action, body });
/** One of the owner's commands, as the host's window makes it. */
const owner = async (share: string, action: string, body: Json, request?: string): Promise<Json> =>
  (await daemon.team.owner.request(message(share, action, body, request)))[0] as Json;

/** One of a member's commands, with what it would be answered over a connection. */
async function as(actor: Actor, action: string, body: Json, request?: string): Promise<Json[]> {
  const answers: Json[] = [];
  const sink = {
    event: () => {},
    answer: (answer: TeamResponse) => void answers.push(answer as Json),
    live: { typing: () => {}, pending: () => {}, transfer: () => {} },
  };
  await perform(actor, teamRequest(actor, message(actor.share, action, body, request)), sink);
  return answers;
}

async function shareProject(start = "start-1") {
  const preview = await owner("unshared", "share", { op: "preview", project: tree });
  const body = { op: "start", project: tree, preview: preview.body.preview };
  const started = await owner("unshared", "share", body, start);
  expect(started).toMatchObject({ type: "accepted" });
  return { share: started.share as string, body };
}

async function admit(share: string, name: string, approval?: string) {
  const device = "device-" + name.toLowerCase();
  const created = await owner(share, "invite", { op: "create" });
  await enroll(share, created.body.invite, device, name, created.body.secret);
  const body = { op: "approve", invite: created.body.invite, device };
  expect(await owner(share, "approve", body, approval)).toMatchObject({ type: "accepted" });
  return { device, body, actor: (await actorFor(share, device))! };
}

const record = (share: string) => readFile(join(dir, "home", "team", `${share}.json`), "utf8");
const granted = (share: string) => committed(share)!.fileGrants?.grants.map((grant) => grant.path) ?? [];

describe("one-shot requests", () => {
  it("start one share, however often and whenever they are repeated", async () => {
    const { share, body } = await shareProject();
    await restart();
    expect(await owner("unshared", "share", body, "start-1")).toMatchObject({ type: "accepted", share });
    expect(await owner("unshared", "share", { ...body, preview: "another" }, "start-1"))
      .toMatchObject({ type: "error", body: { code: "invalid" } });
    expect(await owner(share, "end", {})).toMatchObject({ type: "accepted" });
    await restart();
    // The project could be shared again by now; a repeat of the old request does not do it.
    expect(await owner("unshared", "share", body, "start-1")).toMatchObject({ type: "accepted", share });
    expect(daemon.team.owner.shares()).toEqual([expect.objectContaining({ share, ended: true })]);
    expect((await stat(join(dir, "home", "team-share-requests.json"))).mode & 0o777).toBe(0o600);
  });

  it("give their first answer after a restart and grant nothing again", async () => {
    const { share } = await shareProject();
    const file = { tree, path: "notes.local" };
    expect(await owner(share, "grantFile", { op: "grant", ...file, policy: 0 }, "file-1")).toMatchObject({ type: "accepted" });
    expect(await owner(share, "grantFile", { op: "withdraw", ...file, policy: 1 })).toMatchObject({ type: "accepted" });
    const origin = { origin: "https://api.example.com", purpose: "Test data", policy: 2 };
    expect(await owner(share, "grantOrigin", { op: "grant", ...origin }, "origin-1")).toMatchObject({ type: "accepted" });
    expect(await owner(share, "grantOrigin", { op: "withdraw", origin: origin.origin, policy: origin.policy }))
      .toMatchObject({ type: "accepted" });
    const link = await owner(share, "invite", { op: "create" }, "invite-1");
    expect(link.body.secret).toBeTruthy();
    const sam = await admit(share, "Sam", "approve-1");
    expect(await owner(share, "revoke", { member: sam.actor.member }, "revoke-1")).toMatchObject({ type: "accepted" });
    const kim = await admit(share, "Kim");
    const ai = { member: kim.actor.member, allowed: true };
    expect(await owner(share, "aiAccess", ai, "ai-1")).toMatchObject({ type: "aiAccess", body: { allowed: true } });
    expect(await owner(share, "aiAccess", { ...ai, allowed: false }, "ai-2"))
      .toMatchObject({ type: "aiAccess", body: { allowed: false } });

    await restart();
    vi.mocked(allowDestination).mockClear();
    const invites = committed(share)?.invites.length ?? (await actorFor(share, "host"), committed(share)!.invites.length);

    expect(await owner(share, "grantFile", { op: "grant", ...file, policy: 0 }, "file-1")).toMatchObject({ type: "accepted" });
    expect(granted(share)).toEqual([]);
    // Approvals are in memory alone, so the repeat may not say that the address is allowed.
    expect(await owner(share, "grantOrigin", { op: "grant", ...origin }, "origin-1"))
      .toMatchObject({ type: "error", body: { code: "stale" } });
    expect(allowDestination).not.toHaveBeenCalled();
    // An invite's secret is kept nowhere, so its link cannot be shown a second time.
    expect(await owner(share, "invite", { op: "create" }, "invite-1")).toMatchObject({ type: "error", body: { code: "stale" } });
    expect(committed(share)!.invites).toHaveLength(invites);
    expect(await record(share)).not.toContain(link.body.secret);
    expect(await owner(share, "approve", sam.body, "approve-1")).toMatchObject({ type: "accepted" });
    expect(await owner(share, "revoke", { member: sam.actor.member }, "revoke-1")).toMatchObject({ type: "accepted" });
    expect(await actorFor(share, sam.device)).toBeUndefined();

    const back = (await actorFor(share, kim.device))!;
    // A grant that was since withdrawn is not given again, and its repeat says what holds now.
    expect(await owner(share, "aiAccess", ai, "ai-1"))
      .toMatchObject({ type: "aiAccess", body: { allowed: false, catalogs: [] } });
    expect(canRunAI(back)).toBe(false);
    expect(await owner(share, "grantFile", { op: "grant", tree, path: "app.ts", policy: 0 }, "file-1"))
      .toMatchObject({ type: "error", body: { code: "invalid" } });
  });

  it("are not carried out again where they would grant and it is not known how they ended", async () => {
    const { share } = await shareProject();
    const kim = await admit(share, "Kim");
    const host = (await actorFor(share, "host"))!;
    /** What a daemon that stopped between writing down a request and finishing it leaves. */
    const cutShort = (actor: Actor, action: TeamRequest["action"], body: Json, request: string) =>
      transact(share, (state) => intend(state, actor.member, message(share, action, body, request) as TeamRequest));

    const grant = { op: "grant", tree, path: "notes.local", policy: 0 };
    await cutShort(host, "grantFile", grant, "cut-grant");
    expect(await owner(share, "grantFile", grant, "cut-grant")).toMatchObject({ type: "error", body: { code: "interrupted" } });
    expect(granted(share)).toEqual([]);
    // Asked anew, it is a new decision.
    expect(await owner(share, "grantFile", grant)).toMatchObject({ type: "accepted" });

    // Taking access away is safe to carry out again, and has to be.
    await cutShort(host, "grantFile", { ...grant, op: "withdraw", policy: 1 }, "cut-withdraw");
    expect(await owner(share, "grantFile", { ...grant, op: "withdraw", policy: 1 }, "cut-withdraw"))
      .toMatchObject({ type: "accepted" });
    expect(granted(share)).toEqual([]);
    const ai = { member: kim.actor.member, allowed: true };
    await cutShort(host, "aiAccess", ai, "cut-ai");
    expect(await owner(share, "aiAccess", ai, "cut-ai")).toMatchObject({ type: "error", body: { code: "interrupted" } });
    expect(canRunAI(kim.actor)).toBe(false);
    expect(await owner(share, "aiAccess", ai)).toMatchObject({ body: { allowed: true } });
    await cutShort(host, "aiAccess", { ...ai, allowed: false }, "cut-ai-off");
    expect(await owner(share, "aiAccess", { ...ai, allowed: false }, "cut-ai-off"))
      .toMatchObject({ body: { allowed: false } });
    expect(canRunAI(kim.actor)).toBe(false);
    await cutShort(kim.actor, "leave", {}, "cut-leave");
    expect(await as(kim.actor, "leave", {}, "cut-leave")).toMatchObject([{ type: "accepted" }]);
    expect(await actorFor(share, kim.device)).toBeUndefined();
  });

  it("include no sign-in of a member's own, nor consent for one", async () => {
    const { share } = await shareProject();
    const kim = await admit(share, "Kim");
    for (const [action, body] of [
      ["login", { provider: "codex" }], ["logout", { provider: "codex" }],
      ["consent", { to: "host_trust", provider: "codex", notice: 1 }],
    ] as const) {
      await expect(as(kim.actor, action, body)).rejects.toMatchObject({ code: "unsupported" });
      expect(await owner(share, action, body)).toMatchObject({ type: "error", body: { code: "unsupported" } });
    }
  });

  it("do not start a share again when the first try was cut short", async () => {
    const start = vi.fn(() => new Promise<string>(() => {}));
    const desk = () => ownerDesk({ preview: () => expect.unreachable(), startShare: start, requests: join(dir, "starts.json") });
    const request = message("unshared", "share", { op: "start", project: tree, preview: "preview-1" }, "cut-start");
    void desk().request(request);
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    forgetTeamRequests();
    expect(await desk().request(request)).toMatchObject([{ type: "error", body: { code: "interrupted" } }]);
    expect(start).toHaveBeenCalledOnce();
  });

  it("answer a destination that cannot be approved with an error", async () => {
    const { share } = await shareProject();
    const local = { op: "grant", origin: "https://localhost", purpose: "Test data", policy: 0 };
    expect(await owner(share, "grantOrigin", local)).toMatchObject({ type: "error", body: { code: "invalid" } });
  });
});
