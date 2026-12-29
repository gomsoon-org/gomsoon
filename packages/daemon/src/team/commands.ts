/**
 * What a team request does, for a member's connection and for the host's own
 * window alike. Who is asking comes from the connection, never from the message,
 * and each command is checked against that again here. A request that changes
 * something is carried out once, however often it is sent, also across restarts.
 */
import { randomUUID } from "node:crypto";
import {
  TeamRequestSchema, type Actor, type TeamEvent, type TeamRequest, type TeamResponse,
} from "@gomsoon/protocol";
import { aiChange, readAI, reserveSharedWork } from "./ai-access.js";
import { endedChanges, discardEnded, heldChange, type HeldChange } from "./conflicts.js";
import { openAttachment, openDownload, openEnded, openHeld, type Download } from "./download.js";
import { allowDestination, allowedDestinations, dismissDestination } from "./egress.js";
import { approveInvite, cancelInvite, claimant, createInvite, rejectInvite } from "./enrollment.js";
import { grantFile } from "./files.js";
import { allHistory, chatPage, recordHistory, refreshHistory } from "./history.js";
import { listAllowed } from "./ignore.js";
import { committed, digestOf, openShares, TeamError } from "./journal.js";
import { grantOnce, startOnce, withdrawOnce } from "./ledger.js";
import { actorFor, authorized, canRunAI, endShare, leave, removeMember } from "./roster.js";
import type { SharePreview, StartCancellation } from "./share.js";
import { replay, onQuestion } from "./timeline.js";
import { createTree } from "./trees.js";
import { accept, archive, chatContext, restore } from "./turns.js";

/** The device under which the host's owner is a member of every share it makes. */
export const HOST_DEVICE = "host";
const PAGE_CHARS = 1_000_000;
const FILE_PAGE = 1_000;
const HELD_FILES = 2_000;
const REMEMBERED = 1_000;

const ownerOnly = new Set<TeamRequest["action"]>(["invite", "approve", "revoke", "end", "grantFile", "grantOrigin"]);

// Readers can inspect the project, ask about their own access and leave.
// New actions must opt in here before they are available to a reader.
const readerActions = new Set<TeamRequest["action"]>([
  "history", "files", "download", "attachment", "held", "heldFile", "aiAccess", "leave", "typing",
  // These always return unsupported, including for readers.
  "login", "logout",
]);

/** Only a live connection can type, be sent a file's bytes or be told what waits. */
export interface Live {
  typing(tree: string, chat: string, active: boolean): void;
  /** Tells this connection again what still waits for its member. */
  pending(): void;
  transfer(id: string, request: string, file: Download): void;
}

/** Where the answers to one request go: events that everyone has, and what is for this device alone. */
export interface Sink {
  event(event: TeamEvent): unknown;
  answer(response: TeamResponse): unknown;
  live?: Live;
}

type Body<Type extends TeamResponse["type"]> = Extract<TeamResponse, { type: Type }>["body"];

export const response = <Type extends TeamResponse["type"]>(
  to: { share: string; request: string }, type: Type, body: Body<Type>,
) => ({ version: 1, share: to.share, request: to.request, type, body }) as unknown as TeamResponse;

export const codeOf = (error: unknown) => {
  if (error instanceof TeamError) return error.code;
  console.error("A team request failed:", error);
  return "failed" as const;
};

/** The request, when it is one that this actor's connection may make at all. */
export function teamRequest(actor: Actor, message: unknown): TeamRequest {
  const parsed = TeamRequestSchema.safeParse(message);
  if (!parsed.success) throw new TeamError("invalid");
  const request = parsed.data;
  // Sharing a project is the host's own path, and claiming is the connection's handshake.
  const unsupportedConsent = request.action === "consent" && request.body.to !== "permission";
  if (request.share !== actor.share || !authorized(actor) || request.action === "share" ||
      request.action === "claim" || (actor.role !== "owner" &&
        (ownerOnly.has(request.action) || (!unsupportedConsent && !readerActions.has(request.action) && !canRunAI(actor))))) {
    throw new TeamError("not_allowed");
  }
  return request;
}

/**
 * What this daemon has carried out or is carrying out, so that a repeat shares
 * it. The lasting record is the ledger's: an entry lost from here grants nothing.
 */
const carried = new Map<string, { asked: string; result: Promise<TeamResponse> }>();

function once(who: unknown[], request: TeamRequest, work: () => Promise<TeamResponse>): Promise<TeamResponse> {
  const key = JSON.stringify([...who, request.request]);
  const asked = digestOf(request);
  const prior = carried.get(key);
  if (prior) {
    if (prior.asked !== asked) return Promise.reject(new TeamError("invalid"));
    return prior.result;
  }
  const result = work();
  carried.set(key, { asked, result });
  if (carried.size > REMEMBERED) carried.delete(carried.keys().next().value!);
  // What did not happen can be asked for again.
  result.catch(() => carried.delete(key));
  return result;
}

/** For a daemon that is stopping: what was answered from memory is left to the lasting record. */
export function forgetTeamRequests(): void {
  carried.clear();
}

const lastSeq = async (actor: Actor) => (await allHistory(actor)).at(-1)?.seq ?? 0;

/** Ends every invite, membership, connection, run and sign-in of a share. Members' own copies stay theirs. */
export function closeShare(owner: Actor): Promise<void> {
  return endShare(owner);
}

/** Runs a change of membership and then tells of it, also when clearing up after it failed. */
async function membership(share: string, change: () => Promise<unknown>): Promise<void> {
  try {
    await change();
  } finally {
    await refreshHistory(share).catch(() => {});
  }
}

export async function perform(actor: Actor, request: TeamRequest, sink: Sink): Promise<void> {
  const reply = <Type extends TeamResponse["type"]>(type: Type, body: Body<Type>) =>
    sink.answer(response(request, type, body));
  const accepted = async (run: string | null = null) =>
    response(request, "accepted", { seq: await lastSeq(actor), run });
  const who = [actor.share, actor.member, actor.epoch];
  /** A change that only takes access away: at once, and again if its end is not known. */
  const taking = async (work: () => Promise<TeamResponse>) => void await sink.answer(
    await once(who, request, () => withdrawOnce(actor.share, actor.member, request, work)));
  /** A change that grants something: written down first, and never carried out twice. */
  const granting = (work: () => Promise<TeamResponse>, keep?: (answer: TeamResponse) => unknown) =>
    once(who, request, () => grantOnce(actor.share, actor.member, request, work, keep));
  const live = () => {
    if (!sink.live) throw new TeamError("unsupported");
    return sink.live;
  };
  /** What a change of who has access answers with: its maker may read nothing afterwards. */
  const unordered = () => response(request, "accepted", { seq: 0, run: null });

  switch (request.action) {
    case "history": {
      const { body } = request;
      if (body.of === "context") {
        const context = await chatContext(actor, body.tree, body.chat, undefined, body.recover);
        return void await reply("context", body.chat ? context : { ...context, latest: await lastSeq(actor) });
      }
      if (body.of === "chat") {
        return void await reply("history",
          await chatPage(actor, body.tree, body.chat, body.cursor, body.limit, PAGE_CHARS));
      }
      if (body.of === "pending") {
        live().pending();
        return void await reply("accepted", { seq: 0, run: null });
      }
      const events = (await replay(actor, body.after)).slice(0, body.limit);
      for (const event of events) await sink.event(event);
      return void await reply("accepted", { seq: events.at(-1)?.seq ?? body.after, run: null });
    }
    case "send":
    case "retry": {
      const release = actor.role === "owner" ? reserveSharedWork(actor.share) : undefined;
      try {
        return void await sink.answer(await accepted(await accept(actor, request)));
      } finally {
        release?.();
      }
    }
    case "cancel":
    case "resolve":
      return void await sink.answer(await accepted(await accept(actor, request)));
    case "consent":
      // No member signs in to a provider here, so there is nothing to trust the host with for that.
      if (request.body.to !== "permission") throw new TeamError("unsupported");
      return void await sink.answer(await accepted(await accept(actor, request)));
    case "login":
    case "logout":
      // The host's AI is used by the owner's permission, never by a member's own sign-in.
      throw new TeamError("unsupported");
    case "aiAccess": {
      const { member, allowed } = request.body as { member?: string; allowed?: boolean };
      if (member === undefined) return void await reply("aiAccess", await readAI(actor));
      // Only the owner names a member, also to read.
      if (actor.role !== "owner") throw new TeamError("not_allowed");
      if (allowed !== undefined) {
        const change = aiChange(actor, member, allowed);
        const work = async () => {
          await change();
          return unordered();
        };
        // What the ledger keeps says only that it was done. The answer is what holds now.
        await once(who, request, () => allowed
          ? grantOnce(actor.share, actor.member, request, work)
          : withdrawOnce(actor.share, actor.member, request, work));
      }
      return void await reply("aiAccess", await readAI(actor, member));
    }
    case "archive": {
      const answered = await archive(actor, request);
      if (!("confirmation" in answered)) return void await sink.answer(await accepted());
      const { tree, chat } = request.body;
      return void await reply("archive", { tree, chat, ...answered });
    }
    case "restore":
      await restore(actor, request);
      return void await sink.answer(await accepted());
    case "createTree": {
      const tree = await createTree(actor, request.body.from, request);
      await refreshHistory(actor.share);
      return void await reply("tree", { tree });
    }
    case "files": {
      const { tree, cursor } = request.body;
      const rest = (await listAllowed(actor, tree)).filter((path) => cursor === null || path > cursor);
      const files = rest.slice(0, FILE_PAGE);
      return void await reply("files", { tree, files, next: rest.length > files.length ? files.at(-1)! : null });
    }
    case "held": {
      const { tree, change, cursor = null } = request.body;
      const found = await heldChange(actor, change);
      if (found.tree !== tree) throw new TeamError("not_found");
      const rest = found.files.filter((file) => cursor === null || file.path > cursor);
      const publication = committed(actor.share)?.publications.find(item => item.run === change);
      if (publication && publication.revision !== found.revision) throw new TeamError("stale");
      const conflicts = publication?.conflicts && new Set(publication.conflicts);
      const files = rest.slice(0, HELD_FILES).map(file =>
        conflicts ? { ...file, conflict: conflicts.has(file.path) } : file);
      return void await reply("held", { ...found, files, next: rest.length > files.length ? files.at(-1)!.path : null });
    }
    case "heldFile": {
      const connection = live();
      const { tree, change, revision, path } = request.body;
      const file = await openHeld(actor, tree, change, revision, path);
      const transfer = randomUUID();
      await reply("heldFile", { transfer, tree, change, revision, path, size: file.size });
      return connection.transfer(transfer, request.request, file);
    }
    case "typing": {
      const { tree, chat, active } = request.body;
      return live().typing(tree, chat, active);
    }
    case "download": {
      const connection = live();
      const { tree, path } = request.body;
      const file = await openDownload(actor, tree, path);
      const transfer = randomUUID();
      await reply("download", { transfer, tree, path, size: file.size, revision: file.revision });
      return connection.transfer(transfer, request.request, file);
    }
    case "attachment": {
      const connection = live();
      const { tree, chat, attachment } = request.body;
      const file = await openAttachment(actor, tree, chat, attachment);
      const transfer = randomUUID();
      await reply("attachment", { transfer, tree, chat, attachment, size: file.size });
      return connection.transfer(transfer, request.request, file);
    }
    case "invite": {
      const { body } = request;
      if (body.op === "cancel") {
        return taking(async () => {
          await cancelInvite(actor, body.invite);
          return accepted();
        });
      }
      const created = await granting(
        async () => response(request, "invite", await createInvite(actor)),
        // The secret is for the link alone, and is written down nowhere.
        (answer) => {
          const { secret: _, ...kept } = (answer as Extract<TeamResponse, { type: "invite" }>).body;
          return { ...answer, body: kept };
        },
      ) as Extract<TeamResponse, { type: "invite" }>;
      // So a repeat after a restart has no link to show: that takes a new invite.
      if (!created.body.secret) throw new TeamError("stale");
      return void await sink.answer(created);
    }
    case "approve": {
      const { op, invite, device } = request.body;
      const decide = async () => {
        await membership(actor.share, () =>
          op === "approve" ? approveInvite(actor, invite, device) : rejectInvite(actor, invite, device));
        return accepted();
      };
      return op === "approve" ? void await sink.answer(await granting(decide)) : taking(decide);
    }
    case "revoke":
      return taking(async () => {
        await membership(actor.share, () => removeMember(actor, request.body.member));
        return accepted();
      });
    case "leave":
      return taking(async () => {
        await membership(actor.share, () => leave(actor));
        return unordered();
      });
    case "end":
      return taking(async () => {
        await closeShare(actor);
        return unordered();
      });
    case "grantFile": {
      const { op, tree, path } = request.body;
      const change = async () => {
        await grantFile(actor, request.body);
        await recordHistory(actor.share, request.request,
          [{ type: "file", body: { of: "access", tree, path, shared: op === "grant" } }]);
        return accepted();
      };
      return op === "grant" ? void await sink.answer(await granting(change)) : taking(change);
    }
    case "grantOrigin": {
      const { op, origin, policy } = request.body;
      const change = async () => {
        if ((committed(actor.share)?.fileGrants?.policy ?? 0) !== policy) throw new TeamError("stale");
        // Nothing is awaited from the owner check to the approval, which is made as it is called.
        if (!authorized(actor)) throw new TeamError("not_allowed");
        if (op === "dismiss") {
          if (!dismissDestination(actor.share, origin)) throw new TeamError("stale");
          return accepted();
        }
        await allowDestination(actor.share, origin, op === "grant").catch(() => {
          throw new TeamError("invalid");
        });
        return accepted();
      };
      if (op !== "grant") return taking(change);
      const granted = await granting(change);
      // Approvals last as long as the daemon: a repeat of an earlier one may name none.
      if (!allowedDestinations(actor.share).includes(origin)) throw new TeamError("stale");
      return void await sink.answer(granted);
    }
    case "share":
    case "claim":
      throw new TeamError("not_allowed");
  }
}

export interface OwnerHost {
  preview(project: string): Promise<SharePreview>;
  startShare(project: string, revision: string, cancel?: StartCancellation): Promise<string>;
  covered?(share: string): string[];
  /** The file in which share starts are written down. */
  requests: string;
}

/**
 * The host's own window. It is the only way to share a project, to approve or
 * remove anyone, and to look at what is left after sharing ended. Nothing that a
 * member or a paired phone says reaches it.
 */
export function ownerDesk(host: OwnerHost) {
  const starts = new Map<string, () => void>();
  const ownerOf = async (share: string) => {
    const actor = await actorFor(share, HOST_DEVICE);
    if (!actor) throw new TeamError("not_allowed");
    return actor;
  };
  return {
    /** One team request of the owner's own. Answers in order; a failure is an `error` answer. */
    async request(message: unknown): Promise<(TeamEvent | TeamResponse)[]> {
      const parsed = TeamRequestSchema.safeParse(message);
      if (!parsed.success) throw new TeamError("invalid");
      const request = parsed.data;
      const out: (TeamEvent | TeamResponse)[] = [];
      try {
        if (request.action !== "share") {
          const actor = await ownerOf(request.share);
          await perform(actor, teamRequest(actor, request), {
            event: (event) => out.push(event), answer: (answer) => out.push(answer),
          });
        } else if (request.body.op === "preview") {
          out.push(response(request, "preview", await host.preview(request.body.project)));
        } else {
          const { project, preview } = request.body;
          out.push(await once([HOST_DEVICE], request, async () => {
            let stopped = false;
            const cancelled = new Promise<void>(resolve => {
              starts.set(request.request, () => {
                stopped = true;
                resolve();
              });
            });
            try {
              const started = await startOnce(host.requests, request, async () => {
                const share = await host.startShare(project, preview, { cancelled, isCancelled: () => stopped });
                return { share, seq: await lastSeq(await ownerOf(share)) };
              });
              return response({ share: started.share, request: request.request }, "accepted",
                { seq: started.seq, run: null });
            } finally {
              starts.delete(request.request);
            }
          }));
        }
      } catch (error) {
        out.push(response(request, "error", { code: codeOf(error) }));
      }
      return out;
    },

    /** The original reply decides the outcome if cancellation races the commit. */
    cancelStart(request: string) {
      const start = starts.get(request);
      start?.();
      return !!start;
    },

    /** Every share this host has a record of. `policy` is what a grant has to name. */
    shares: () => openShares().map(({ share, project, ended, fileGrants }) => {
      const covered = host.covered?.(share);
      return { share, project, ended, policy: fileGrants?.policy ?? 0, ...(covered?.length ? { covered } : {}) };
    }),

    /** Who is waiting to be let in, with the number to compare. */
    async claims(share: string) {
      const actor = await ownerOf(share);
      const pending = committed(share)?.invites.filter((invite) => invite.state === "pending") ?? [];
      const found = await Promise.all(pending.map((invite) => claimant(actor, invite.id).catch(() => undefined)));
      return found.flatMap((body) =>
        body ? [response({ share, request: "claims" }, "claimant", body) as Extract<TeamResponse, { type: "claimant" }>] : []);
    },

    /**
     * A file for the owner's own window to save or look at, under the checks a
     * member's is under. Once sharing has ended only held results are left.
     */
    async file(share: string, action: string, body: unknown): Promise<Download> {
      const parsed = TeamRequestSchema.safeParse({ version: 1, share, request: "owner-file", action, body });
      const request = parsed.success ? parsed.data : undefined;
      if (request?.action !== "download" && request?.action !== "attachment" && request?.action !== "heldFile") {
        throw new TeamError("invalid");
      }
      if (committed(share)?.ended) {
        if (request.action !== "heldFile") throw new TeamError("not_allowed");
        return openEnded(share, request.body.change, request.body.revision, request.body.path);
      }
      const actor = await ownerOf(share);
      if (request.action === "download") return openDownload(actor, request.body.tree, request.body.path);
      if (request.action === "attachment") {
        return openAttachment(actor, request.body.tree, request.body.chat, request.body.attachment);
      }
      const { tree, change, revision, path } = request.body;
      return openHeld(actor, tree, change, revision, path);
    },

    /** The addresses approved just now, and the version a change of them has to name. */
    async destinations(share: string): Promise<{ policy: number; allowed: string[] }> {
      await ownerOf(share);
      return { policy: committed(share)?.fileGrants?.policy ?? 0, allowed: allowedDestinations(share) };
    },

    /** Hears of each address a run was refused, whether or not a connection is open. */
    onDestination: (listener: (share: string, message: TeamResponse) => void): (() => void) =>
      onQuestion((share, message) => { if (message.type === "origin") listener(share, message); }),

    /** Results neither applied nor thrown away when sharing ended. */
    held: (share: string): Promise<HeldChange[]> => endedChanges(share),
    discard: (share: string, change: string, revision: number): Promise<void> =>
      discardEnded(share, change, revision),
  };
}

export type OwnerDesk = ReturnType<typeof ownerDesk>;
