/**
 * The app's side of shared projects: it serves the members who connect to this
 * computer, keeps this computer's own memberships, and carries out what the
 * app's page asks. The page can ask only what is listed here. It is never given
 * a saved link, and it names no path on this computer.
 */
import { basename, join } from "node:path";
import type { DesktopBridgeClient, RunningDaemon } from "@gomsoon/daemon";
import { openGuest } from "@gomsoon/daemon/dist/team/guest.js";
import { committed, TeamError } from "@gomsoon/daemon/dist/team/journal.js";
import { TeamRequestSchema, type TeamEvent, type TeamResponse, type TeamTyping } from "@gomsoon/protocol";
import { teamMember, writeWhole, type FileAction, type MemberUpdate } from "./member.js";
import { startTeam, type TeamApp, type TeamAppOptions } from "./peer.js";

type Claimant = Extract<TeamResponse, { type: "claimant" }>;

export type SharedUpdate =
  | MemberUpdate
  /** A team link was opened. `link` names it for `join`; null when it cannot be read. */
  | { type: "invitation"; link: string | null }
  /** Who is waiting for this computer's owner to let them in. */
  | { type: "claims"; share: string; claims: Claimant[] }
  /** What the owner's own connection to a share hears. */
  | { type: "owner"; share: string; message: TeamEvent | TeamTyping | TeamResponse };

/** A failure is a code alone: no paths, and nothing of what was thrown. */
export type SharedReply = { ok: true; value: unknown } | { ok: false; code: string };

export interface SharedOptions extends Pick<TeamAppOptions, "env" | "folder" | "vault" | "engine"> {
  daemon: RunningDaemon["team"] | DesktopBridgeClient["team"];
  tell(update: SharedUpdate): void;
  notify(title: string, body: string): void;
  /** Asks the user where a file goes. Nothing is written when they do not say. */
  chooseSave(name: string): Promise<string | undefined>;
  retryMs?: number;
}

export interface Shared {
  openLink(url: string): void;
  /** One call from the app's page. */
  handle(message: unknown): Promise<SharedReply>;
  wake(): void;
  close(): void;
}

type OwnerConnection = Awaited<ReturnType<RunningDaemon["team"]["connectOwner"]>>;

/** What an owner's connection does not carry: it would hand on a secret, or lose a file's bytes. */
const ownCallOnly = new Set(["invite", "download", "attachment", "heldFile"]);

/** Nor a request of a member's: these have calls of their own, which also write the file or forget the link. */
const namedCallOnly = new Set(["download", "attachment", "heldFile", "leave"]);

/** The longest file the page is given to show; a longer one can only be saved. */
const VIEW_BYTES = 1024 * 1024;

/** What the page is shown of a file: its text, or why there is none. */
function shown({ size, bytes }: { size: number; bytes?: Uint8Array }) {
  if (!bytes) return { size, text: null, reason: "too_large" };
  try {
    if (!bytes.includes(0)) return { size, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    // Not UTF-8.
  }
  return { size, text: null, reason: "not_text" };
}

const codeOf = (error: unknown) => {
  if (error instanceof TeamError) return error.code;
  const reason = (error as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" ? reason : "failed";
};

export function startShared(options: SharedOptions): Shared {
  const { env, folder, vault, engine, daemon, tell, notify, chooseSave, retryMs } = options;
  const owned = new Map<string, OwnerConnection>();
  /** Claims the user has been told about. A guest who reconnects claims again. */
  const announced = new Set<string>();
  let invitation: string | null = null;
  const failed = () => console.warn("Team connections are unavailable");

  async function claimed(share: string) {
    const claims = await daemon.owner.claims(share);
    tell({ type: "claims", share, claims });
    for (const { body } of claims) {
      const claim = JSON.stringify([share, body.invite, body.device]);
      if (announced.has(claim)) continue;
      announced.add(claim);
      notify("Someone is waiting to join", `${body.name} asks to join a shared project.`);
    }
  }

  // Heard from the daemon itself, so that the owner is told with no connection open.
  const stopHearing = daemon.owner.onDestination((share, message) => {
    if (message.type !== "origin") return;
    notify("A shared run needs your approval", `A command in a shared project asks to reach ${message.body.origin}`);
    // An open connection of the owner's brings the page the same message.
    if (!owned.has(share)) tell({ type: "owner", share, message });
  });

  let team: TeamApp | undefined;
  try {
    team = startTeam({
      env, folder, vault, engine,
      onMember: (actor, channel, ended) => {
        ended.addEventListener("abort", daemon.serve(actor, channel), { once: true });
      },
      onClaim: (share) => void claimed(share).catch(() => {}),
    });
    team?.hosting.catch(failed);
  } catch {
    failed();
  }
  // Status updates for a pending join name no project. Only one may be in flight.
  let joining: { link: string; controller: AbortController } | undefined;
  const member = team && teamMember({
    file: join(folder, "shares.sealed"), vault, tell, retryMs,
    join: (link, signal, events) => {
      if (!joining || joining.link !== link) throw new TeamError("invalid");
      return team.join(link, AbortSignal.any([signal, joining.controller.signal]), events);
    },
    resume: (link, signal, events) => team.resume(link, signal, events),
    depart: (link, signal) => team.depart(link, signal),
  });
  void member?.resumeAll().catch(failed);

  async function carry(message: unknown): Promise<unknown> {
    const asked = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>;
    const text = (name: string) => {
      const value = asked[name];
      if (typeof value !== "string" || !value) throw new TeamError("invalid");
      return value;
    };
    const body = () => {
      const value = asked["body"];
      if (typeof value !== "object" || value === null) throw new TeamError("invalid");
      return value as Record<string, unknown>;
    };

    const kind = (): FileAction => {
      const value = asked["kind"];
      if (value !== "download" && value !== "attachment" && value !== "heldFile") throw new TeamError("invalid");
      return value;
    };
    /** Asks where a file goes, under the name it has. */
    const destination = (of: FileAction, wanted: Record<string, unknown>) => {
      const suggested = basename(String((of === "attachment" ? asked["name"] : wanted["path"]) ?? ""));
      return chooseSave(/^\.{0,2}$/.test(suggested) ? "file" : suggested);
    };

    // The owner's own files and clearing up after a share that ended need no team connection.
    switch (asked["op"]) {
      case "owner.shares":
        return await daemon.owner.shares();
      case "owner.held":
        return daemon.owner.held(text("share"));
      case "owner.discard": {
        const revision = asked["revision"];
        if (!Number.isInteger(revision)) throw new TeamError("invalid");
        return daemon.owner.discard(text("share"), text("change"), revision as number);
      }
      case "owner.destinations":
        return daemon.owner.destinations(text("share"));
      case "owner.view": {
        const file = await daemon.owner.file(text("share"), kind(), body());
        if (file.size > VIEW_BYTES) return shown(file);
        const parts: Uint8Array[] = [];
        for await (const part of file.chunks()) parts.push(part);
        return shown({ size: file.size, bytes: Buffer.concat(parts) });
      }
      case "owner.save": {
        const [share, of, wanted] = [text("share"), kind(), body()];
        const chosen = await destination(of, wanted);
        if (!chosen) return { saved: false };
        // Opened after the dialog, so that what is checked is how things are now.
        const file = await daemon.owner.file(share, of, wanted);
        await writeWhole(chosen, async (handle) => {
          for await (const part of file.chunks()) await handle.writeFile(part);
        });
        return { saved: true };
      }
    }
    if (!team || !member) throw new TeamError("unsupported");

    switch (asked["op"]) {
      case "status": {
        if (env["GOMSOON_TEAM_OPERATOR_ROUTE"]) await team.hosting.catch(() => {});
        const saved = await member.shares().catch(() => undefined);
        return {
          configured: true, invitation, shares: saved ?? member.liveShares(), owned: await daemon.owner.shares(),
          ...(saved ? {} : { storageError: true }),
          ...(team.ordinary() === undefined ? {} : { ordinary: team.ordinary() }),
        };
      }
      case "owner.cancelStart":
        return await daemon.owner.cancelStart(text("request"));
      case "ordinary":
        if (typeof asked["enabled"] !== "boolean" || team.ordinary() === undefined) throw new TeamError("invalid");
        team.useOrdinary(asked["enabled"]);
        return;
      case "owner.prepare": {
        await team.hosting;
        try {
          const guest = await openGuest("share-check", "codex");
          await guest.close();
          return { ready: true };
        } catch {
          throw new TeamError("isolation_failed");
        }
      }
      case "cancelJoin":
        if (joining && joining.link === text("link")) joining.controller.abort();
        return;
      case "join": {
        const link = text("link");
        if (joining) throw new TeamError("unavailable");
        joining = { link, controller: new AbortController() };
        try {
          const share = await member.join(link, text("name"));
          if (invitation === link) invitation = null;
          return { share };
        } finally {
          joining = undefined;
        }
      }
      case "connect":
        return member.connect(text("share"));
      case "disconnect":
        return member.disconnect(text("share"));
      case "forget":
        return member.forget(text("share"));
      case "leave":
        return member.leave(text("share"));
      case "replay":
        return member.replay(text("share"));
      case "request": {
        const action = text("action");
        if (namedCallOnly.has(action)) throw new TeamError("unsupported");
        return member.request(
          text("share"), action, body(), asked["request"] === undefined ? undefined : text("request"),
        );
      }
      case "save": {
        const [share, of, wanted] = [text("share"), kind(), body()];
        const chosen = await destination(of, wanted);
        if (!chosen) return { saved: false };
        await member.save(share, of, wanted, chosen);
        return { saved: true };
      }
      case "view":
        return shown(await member.view(text("share"), kind(), body(), VIEW_BYTES));
      case "owner.request": {
        const answers = await daemon.owner.request(asked["message"]);
        return Promise.all(answers.map(async (answer) => {
          if (!("type" in answer) || answer.type !== "invite") return answer;
          // The link is what the owner passes on; the secret is nowhere else.
          const { invite, secret, expiresAt } = answer.body;
          const link = await team.link(answer.share, invite, secret);
          return { ...answer, body: { invite, expiresAt, link } };
        }));
      }
      case "owner.invites": {
        const share = text("share");
        if (!(await daemon.owner.shares()).some(item => item.share === share && !item.ended)) throw new TeamError("not_allowed");
        // A reload cannot recover the link. Its owner can still cancel it.
        const now = Date.now();
        return (committed(share)?.invites ?? []).flatMap(({ id, issued, state }) => {
          const expires = issued + 24 * 60 * 60 * 1000;
          return state !== "closed" && now < expires ? [{ invite: id, expiresAt: new Date(expires).toISOString() }] : [];
        });
      }
      case "owner.claims":
        return daemon.owner.claims(text("share"));
      case "owner.open": {
        const share = text("share");
        const connection = await daemon.connectOwner(share, (heard) => tell({ type: "owner", share, message: heard }));
        owned.get(share)?.close();
        owned.set(share, connection);
        return;
      }
      case "owner.send": {
        const share = text("share");
        const connection = owned.get(share);
        if (!connection) throw new TeamError("not_found");
        const request = TeamRequestSchema.safeParse(asked["message"]);
        if (!request.success || request.data.share !== share) throw new TeamError("invalid");
        if (ownCallOnly.has(request.data.action)) throw new TeamError("unsupported");
        // Ending a share ends its connections.
        if ((await daemon.owner.shares()).some((found) => found.share === share && found.ended)) {
          throw new TeamError("not_allowed");
        }
        return connection.send(request.data);
      }
      case "owner.close": {
        const share = text("share");
        owned.get(share)?.close();
        owned.delete(share);
        return;
      }
      default:
        throw new TeamError("invalid");
    }
  }

  return {
    openLink: (url) => {
      if (!team) return;
      invitation = team.openLink(url) ?? null;
      tell({ type: "invitation", link: invitation });
    },
    handle: async (message) => {
      try {
        return { ok: true, value: (await carry(message)) ?? null };
      } catch (error) {
        return { ok: false, code: codeOf(error) };
      }
    },
    wake: () => {
      team?.reconnectNow();
      member?.wake();
    },
    close: () => {
      stopHearing();
      for (const connection of owned.values()) connection.close();
      owned.clear();
      member?.close();
      team?.close();
    },
  };
}
