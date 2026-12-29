import {
  TeamRequestSchema,
  TeamResponseSchema,
  type TeamApprovalTarget,
  type TeamEvent,
  type TeamRequest,
  type TeamResponse,
  type TeamTyping,
} from "@gomsoon/protocol";
import { useEffect, useRef, useState } from "react";

export type Body<T extends TeamResponse["type"]> = Extract<TeamResponse, { type: T }>["body"];
export type Preview = Body<"preview">;
export type Owned = { share: string; project: string; covered?: string[]; ended: boolean; policy: number };
export type Entry = {
  share: string;
  connected: boolean;
  unsaved?: boolean;
  stopped?: boolean;
  leaving?: boolean;
  reason?: string;
};
export type TeamStatus = {
  configured: true;
  ordinary?: boolean;
  storageError?: boolean;
  invitation: string | null;
  shares: Entry[];
  owned: Owned[];
};
export type Update =
  | { type: "claims"; share: string; claims: Extract<TeamResponse, { type: "claimant" }>[] }
  | { type: "owner" | "message"; share: string; message: TeamResponse | TeamEvent | TeamTyping }
  | { type: "status"; share: string | null; state: string; code?: string; reason?: string }
  | { type: "invitation"; link: string | null };

interface Bridge {
  onReview?(listener: (target: TeamApprovalTarget) => void): () => void;
  call(input: unknown): Promise<{ ok: true; value: unknown } | { ok: false; code: string } | undefined>;
  onUpdate(listener: (update: Update) => void): () => void;
}

export const teamBridge = () => (globalThis as { gomsoonDesktop?: { team?: Bridge } }).gomsoonDesktop?.team;

export async function call<T = void>(op: string, args: object = {}): Promise<T> {
  const reply = await teamBridge()?.call({ op, ...args });
  if (!reply?.ok) throw new Error(reply?.code ?? "unavailable");
  return reply.value as T;
}

export async function teamStatus() {
  if (!teamBridge()) return null;
  const status = await call<TeamStatus | { configured: false }>("status").catch((error) => {
    if (error instanceof Error && error.message === "unsupported") return null;
    throw error;
  });
  if (status === null || status?.configured === false) return null;
  if (status?.configured !== true || !Array.isArray(status.owned) || !Array.isArray(status.shares)) {
    throw new Error("unavailable");
  }
  return status;
}

export function covers(owned: Owned, id: string | undefined) {
  return !owned.ended && !!id && (owned.project === id || !!owned.covered?.includes(id));
}

export function ownerIssue(error: unknown) {
  if (error instanceof Error && error.message === "not_allowed") {
    return "This action is unavailable. Check whether the project is already shared and refresh access.";
  }
  return issue(error);
}

export function issue(error: unknown): string {
  switch (error instanceof Error ? error.message : error) {
    case "expired":
      return "This link expired. Ask for a new invitation.";
    case "refused":
    case "not_allowed":
    case "replaced":
      return "Access denied. This link may have been used or cancelled. Ask for a new invitation.";
    case "rate":
      return "The setup server’s request limit was reached. Wait a minute and try again.";
    case "connections":
    case "capacity":
      return "The setup server is busy. Try again later. Existing direct connections stay open.";
    case "host_offline":
      return "The host is offline. Try again when the owner’s Mac is awake.";
    case "direct_failed":
    case "signaling":
      return "Couldn’t connect directly. Check both networks and try again.";
    case "isolation_failed":
      return "Couldn’t start isolated Linux. Check virtualization support and the image download, then try again.";
    case "unsupported":
      return "Unavailable here. Check the project and desktop setup.";
    case "stale":
      return "The project or its permissions changed. Refresh and review again.";
    case "invalid":
      return "Check the details and try again.";
    case "sign_in_required":
      return "The project owner needs to check the AI account on the host.";
    case "cleanup_pending":
      return "You left. The host hasn’t confirmed your departure yet.";
    case "unanswered":
      return "The host stopped responding. Access may have ended.";
    case "unsaved":
      return "Couldn’t save access. Check the key store before reconnecting.";
    default:
      return "Couldn’t complete the request. Check the connection and try again.";
  }
}

export function request(
  share: string,
  action: TeamRequest["action"],
  body: object,
  id?: string
): TeamRequest {
  return TeamRequestSchema.parse({ version: 1, share, request: id ?? crypto.randomUUID(), action, body });
}

export type Invite = { invite: string; expiresAt: string; link?: string };
type Answer =
  | TeamEvent
  | Exclude<TeamResponse, { type: "invite" }>
  | { type: "invite"; body: Invite; share: string; request: string };

async function answers(message: TeamRequest) {
  const result = await call<Answer[]>("owner.request", { message });
  if (!Array.isArray(result) || !result.length) throw new Error("unavailable");
  for (const answer of result) {
    if (answer.type === "error" && !("seq" in answer)) throw new Error(answer.body.code);
    if (
      answer.share !== message.share &&
      !(message.action === "share" && message.body.op === "start" && answer.type === "accepted")
    )
      throw new Error("invalid");
    if (!("seq" in answer) && answer.request !== message.request) throw new Error("invalid");
  }
  return result;
}

export async function sendTeam(message: TeamRequest): Promise<TeamEvent[]> {
  const result = await answers(message);
  if (result.at(-1)?.type !== "accepted") throw new Error("invalid");
  return result.filter((a): a is TeamEvent => "seq" in a);
}

export async function owner<T extends "accepted" | "preview" | "invite" = "accepted">(
  share: string,
  action: TeamRequest["action"],
  body: object,
  expected: T = "accepted" as T,
  id?: string
) {
  const message = request(share, action, body, id);
  const answer = (await answers(message)).at(-1);
  if (answer?.type !== expected) throw new Error("invalid");
  return answer as Extract<Answer, { type: T }>;
}

export async function prepare() {
  if ((await call<{ ready: boolean }>("owner.prepare"))?.ready !== true) throw new Error("isolation_failed");
}

/** Keep overlapping changes out, including a double click before React paints. */
export function useAction(describe = issue) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function run(work: (current: () => boolean) => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      await work(() => mounted.current);
    } catch (error) {
      setError(describe(error));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { run, busy, error };
}

export type Session = { share: string; owner: boolean };
export async function teamRequest(
  session: Session,
  action: TeamRequest["action"],
  body: object,
  id?: string
) {
  const { share } = session;
  const message = request(share, action, body, id);
  const answer = session.owner
    ? (await answers(message)).at(-1)
    : await call<TeamResponse>("request", { share, action, body, request: message.request });
  if (!answer || "seq" in answer || answer.share !== share || answer.request !== message.request)
    throw new Error("invalid");
  if (answer.type === "error") throw new Error(answer.body.code);
  return answer;
}

export function liveRequest(session: Session, action: "history" | "typing", body: object) {
  const { share } = session;
  const message = request(share, action, body);
  return session.owner
    ? call("owner.send", { share, message })
    : call("request", { share, action, body, request: message.request });
}

export async function replay(
  session: Session,
  receive: (events: TeamEvent[]) => void,
  current: () => boolean
) {
  const { share } = session;
  if (!session.owner) return call("replay", { share });
  await replayOwned(share, receive, current);
  if (current()) await liveRequest(session, "history", { of: "pending" });
}

export async function replayOwned(
  share: string,
  receive: (events: TeamEvent[]) => void,
  current: () => boolean,
  after = 0,
) {
  while (current()) {
    const page = await sendTeam(request(share, "history", { of: "events", after, limit: 500 }));
    if (!current()) return;
    for (const event of page) if (event.seq !== ++after) throw new Error("stale");
    receive(page);
    if (page.length < 500) break;
  }
}

/** An empty body always means this connection's own access, including for the owner. */
export async function aiAccess(
  session: Session,
  target: { self: string } | { member: string; allowed?: boolean },
) {
  const member = "self" in target ? target.self : target.member;
  const reply = TeamResponseSchema.parse(await teamRequest(session, "aiAccess", "self" in target ? {} : target));
  if (
    reply.type !== "aiAccess" ||
    reply.body.member !== member ||
    ("allowed" in target && reply.body.allowed !== target.allowed)
  ) throw new Error("stale");
  return reply.body;
}
