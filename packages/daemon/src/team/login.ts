/**
 * One provider sign-in per identity, held by the provider's own CLI inside a VM
 * that exists only for it. The sign-in lives in that VM's memory: closing the
 * VM removes it, and a daemon restart means signing in again. Nothing here
 * reads, copies or stores a token, and nothing from the host is offered to it.
 *
 * The caller decides who may ask: it must have authenticated the member, and
 * must show a watcher's events to that member only.
 */
import { randomUUID } from "node:crypto";
import { CodexRpc } from "./codex-rpc.js";
import { configureProviderGuest } from "./guest-policy.js";
import { openGuest, startCli, type Guest } from "./guest.js";
import { identityKey, type Identity } from "./identity.js";

export const hostTrustNotice =
  "The host computer's administrator can access this sign-in. Continue only if you trust them. " +
  "You will need to sign in again after the host restarts.";

export type LoginEvent =
  | { state: "pending"; verificationUrl: string; userCode: string; notice: string }
  | { state: "ready"; notice: string }
  | { state: "unavailable" }
  | { state: "signed_out" };

export interface ProviderSession {
  rpc: CodexRpc;
  /** Calls `cancel` if the member is signed out; returns how to stop that. */
  track(cancel: () => void): () => void;
  /** Removes this sign-in, and never a later one, after the provider refused it. */
  expire(): void;
}

interface Session {
  key: string;
  who: Identity;
  guest?: Guest;
  rpc?: CodexRpc;
  ready: boolean;
  dropped: boolean;
  runs: Set<() => void>;
  result: Promise<"ready" | "unavailable">;
  abandon?: () => void;
}

// The device code's own lifetime at the provider.
const signInLimit = 15 * 60_000;
const sessions = new Map<string, Session>();
/** VMs that may still hold a sign-in, by identity, until their removal is confirmed. */
const closing = new Map<string, Set<Guest>>();
const retries = new Map<string, NodeJS.Timeout>();
/** Removals under way, by identity: revoking again or signing in again waits for the same one. */
const removals = new Map<string, Promise<boolean>>();
const states = new Map<string, LoginEvent>();
const watchers = new Map<string, Set<(event: LoginEvent) => void>>();
/** How often each identity was revoked, so that no earlier request survives one. */
const revocations = new Map<string, number>();

// A watcher's failure stays its own: it must not stop the others, a sign-in or a removal.
async function tell(watcher: (event: LoginEvent) => void, event: LoginEvent) {
  await watcher(event);
}

function publish(key: string, event: LoginEvent) {
  states.set(key, event);
  for (const watcher of watchers.get(key) ?? []) void tell(watcher, event).catch(() => {});
}

/** Sign-in progress of one identity, starting with where it stands now. */
export function watchLogin(who: Identity, listener: (event: LoginEvent) => void): () => void {
  const key = identityKey(who);
  const own = watchers.get(key) ?? new Set();
  watchers.set(key, own.add(listener));
  const state = states.get(key);
  if (state) void tell(listener, state).catch(() => {});
  return () => own.delete(listener);
}

export function providerSession(who: Identity): ProviderSession | undefined {
  const session = sessions.get(identityKey(who));
  if (!session?.ready || !session.rpc) return;
  return {
    rpc: session.rpc,
    track(cancel) {
      session.runs.add(cancel);
      return () => session.runs.delete(cancel);
    },
    expire() {
      if (sessions.get(session.key) === session) void revokeLogin(session.who).catch(() => {});
    },
  };
}

/** Ends every use of a session at once. Its VM still has to be removed. */
function drop(session: Session, state: "unavailable" | "signed_out") {
  if (session.dropped) return;
  session.dropped = true;
  session.ready = false;
  sessions.delete(session.key);
  // Held before anyone hears of it, so that no new VM opens while this one may still hold the sign-in.
  if (session.guest) hold(session.key, session.guest);
  for (const cancel of [...session.runs]) cancel();
  session.abandon?.();
  publish(session.key, { state });
}

function hold(key: string, guest: Guest): Set<Guest> {
  const held = closing.get(key) ?? new Set<Guest>();
  closing.set(key, held.add(guest));
  return held;
}

async function discard(key: string, guest: Guest): Promise<boolean> {
  const held = hold(key, guest);
  try {
    await guest.close();
  } catch {
    retry(key, 1_000);
    return false;
  }
  held.delete(guest);
  // Another removal of the same VM may have finished first, and a newer set begun.
  if (!held.size && closing.get(key) === held) closing.delete(key);
  return true;
}

/** Whether no earlier VM of this identity is left, after trying to remove them. */
async function cleared(key: string): Promise<boolean> {
  const results = await Promise.all([...closing.get(key) ?? []].map((guest) => discard(key, guest)));
  return results.every(Boolean);
}

function retry(key: string, delay: number) {
  if (retries.has(key)) return;
  const timer = setTimeout(async () => {
    const done = await cleared(key);
    retries.delete(key);
    if (!done) retry(key, Math.min(delay * 2, 60_000));
  }, delay);
  timer.unref();
  retries.set(key, timer);
}

/** The provider's own device sign-in. Anything unexpected leaves it unavailable. */
async function signIn(session: Session): Promise<"ready" | "unavailable"> {
  const { key, who } = session;
  const current = () => {
    if (session.dropped) throw new Error("Sign-in abandoned");
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const guest = await openGuest("login-" + randomUUID(), "codex");
    session.guest = guest;
    current();
    await configureProviderGuest(guest, who.share, "codex");
    let cli: Awaited<ReturnType<typeof startCli>> | undefined;
    const rpc = new CodexRpc(async (text) => cli!.write(text));
    session.rpc = rpc;
    cli = await startCli(guest, {
      data: (text) => rpc.receive(text),
      end: () => {
        rpc.end();
        const state = session.ready ? "signed_out" : "unavailable";
        if (session.dropped) return;
        drop(session, state);
        void discard(key, guest);
      },
    });
    current();
    await rpc.request("initialize", {
      clientInfo: { name: "gomsoon", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    current();
    rpc.notify("initialized", {});

    const completed = new Promise<{ loginId?: string; success?: boolean }>((resolve, reject) => {
      rpc.onNotification((method, params) => {
        if (method === "account/login/completed") resolve(params);
      });
      session.abandon = () => reject(new Error("Sign-in abandoned"));
      timer = setTimeout(session.abandon, signInLimit);
      timer.unref();
    });
    completed.catch(() => {});
    const started = await rpc.request("account/login/start", { type: "chatgptDeviceCode" });
    current();
    const url = URL.canParse(started?.verificationUrl) ? new URL(started.verificationUrl) : undefined;
    // Only the provider's own sign-in page is ever shown to a member.
    if (started.type !== "chatgptDeviceCode" || url?.origin !== "https://auth.openai.com" ||
        url.username || url.password || !/^[A-Za-z0-9-]{4,32}$/.test(started.userCode)) {
      throw new Error("Unexpected sign-in answer");
    }
    publish(key, { state: "pending", verificationUrl: url.href, userCode: started.userCode, notice: hostTrustNotice });
    const outcome = await completed;
    if (outcome.success !== true || outcome.loginId !== started.loginId) throw new Error("Sign-in refused");
    const answer = await rpc.request("account/read", { refreshToken: false });
    // The member's own subscription, free or paid. Never an API key.
    if (answer?.account?.type !== "chatgpt") throw new Error("Not a personal sign-in");
    current();
    session.ready = true;
    publish(key, { state: "ready", notice: hostTrustNotice });
    return "ready";
  } catch {
    // The reason stays here: the CLI's messages can name an account.
    drop(session, "unavailable");
    if (session.guest) await discard(key, session.guest);
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

export async function login(who: Identity): Promise<"ready" | "unavailable"> {
  let key: string;
  try {
    key = identityKey(who);
  } catch {
    return "unavailable";
  }
  // Only a provider whose own controls keep its tools out of the sign-in VM.
  if (who.provider !== "codex") {
    publish(key, { state: "unavailable" });
    return "unavailable";
  }
  const current = sessions.get(key);
  if (current) return current.result;
  // Nothing is awaited when no VM is left over, so a revocation cannot slip past.
  if (removals.has(key) || closing.has(key)) {
    const revoked = revocations.get(key);
    const removed = await (removals.get(key) ?? cleared(key));
    if (revocations.get(key) !== revoked) return "unavailable";
    if (!removed) {
      publish(key, { state: "unavailable" });
      return "unavailable";
    }
  }
  const raced = sessions.get(key);
  if (raced) return raced.result;
  const session: Session = {
    key, who: { ...who }, ready: false, dropped: false, runs: new Set(), result: Promise.resolve("unavailable"),
  };
  sessions.set(key, session);
  session.result = signIn(session);
  return session.result;
}

/** Signs a dropped session out and reports whether every VM of the identity is gone. */
async function remove(key: string, session: Session | undefined, signedIn: boolean): Promise<boolean> {
  try {
    // Lets the CLI withdraw its own token. The VM goes whether or not it can.
    if (signedIn) await session!.rpc!.request("account/logout", undefined, 5_000).catch(() => {});
    if (session?.guest) await discard(key, session.guest);
    // Still opening its VM: that flow sees it was dropped and removes it.
    else await session?.result;
    return await cleared(key);
  } finally {
    removals.delete(key);
  }
}

/**
 * Signs one identity out, for sign-out, leaving, removal and the end of sharing.
 * Reuse is blocked before anything is awaited. Rejects while a VM that may
 * still hold the sign-in cannot be confirmed gone; that removal keeps retrying.
 */
export async function revokeLogin(who: Identity): Promise<void> {
  const key = identityKey(who);
  revocations.set(key, (revocations.get(key) ?? 0) + 1);
  let removal = removals.get(key);
  const session = sessions.get(key);
  if (!removal && (session || closing.has(key))) {
    let finish!: (gone: Promise<boolean>) => void;
    removal = new Promise<boolean>((resolve) => { finish = resolve; });
    // Registered before any watcher hears of it and before anything is awaited.
    removals.set(key, removal);
    const signedIn = session?.ready === true;
    if (session) drop(session, "signed_out");
    finish(remove(key, session, signedIn));
  }
  if (removal && !(await removal)) throw new Error("Provider sign-in removal is pending");
}
