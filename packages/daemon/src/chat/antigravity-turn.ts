import { randomUUID } from "node:crypto";
import type { QuotaWaitCancelReason } from "@gomsoon/protocol";
import { DEFAULT_COOLDOWN_MS } from "../accounts/error-classifier.js";
import { defaultAbortableSleep } from "../accounts/turn-router.js";
import {
  ANTIGRAVITY_SIGN_IN_MESSAGE,
  isAgySignedOut,
  parseAgyQuotaNotice,
  readAgyQuota,
  type AgyQuotaNotice,
} from "../providers/antigravity.js";

const MAX_WAITS = 12;
// agy cuts the reset time down to whole seconds.
const RESET_SLACK_MS = 2_000;

/** Holds back a chunk that reads as a quota notice until it is clear whether it ends the turn. */
export class AgyQuotaGate {
  private held: { text: string; notice: AgyQuotaNotice } | null = null;

  /** The texts to show now that `text` has arrived. */
  push(text: string): string[] {
    const shown = this.release();
    const notice = parseAgyQuotaNotice(text);
    if (notice) this.held = { text, notice };
    else shown.push(text);
    return shown;
  }

  /** Something followed the held chunk, so it was part of the answer. */
  release(): string[] {
    const texts = this.held ? [this.held.text] : [];
    this.held = null;
    return texts;
  }

  /** The notice that ended the turn, if one did. */
  take(): AgyQuotaNotice | null {
    const notice = this.held?.notice ?? null;
    this.held = null;
    return notice;
  }
}

export class AgyQuotaError extends Error {
  constructor(readonly notice: AgyQuotaNotice) {
    super(notice.message);
    this.name = "AgyQuotaError";
  }
}

interface QuotaTarget {
  id: string;
  label: string;
}

export interface AntigravityTurnParams {
  model?: string;
  signal: AbortSignal;
  cancelReason: () => QuotaWaitCancelReason;
  /** Runs the turn once; `isRetry` marks a run that follows a quota wait. */
  attempt: (isRetry: boolean) => Promise<void>;
  /** Hands over a way to end the current wait early, and takes it back with null. */
  setRetry: (retry: (() => void) | null) => void;
  onQuotaWaitStarted: (event: {
    waitToken: string;
    targetAccount: QuotaTarget;
    resumeAt: string;
    startedAt: string;
  }) => void;
  onQuotaWaitResumed: (event: { waitToken: string; account: QuotaTarget }) => void;
  onQuotaWaitCancelled: (event: { waitToken: string; reason: QuotaWaitCancelReason }) => void;
}

/** Gemini models and third-party models run out separately. */
function quotaTarget(model: string | undefined, message: string): QuotaTarget {
  if (/third-party/i.test(message) || /^(?:claude|gpt)-/.test(model ?? "")) {
    return { id: "antigravity-third-party", label: "Antigravity Claude/GPT quota" };
  }
  return model?.startsWith("gemini-")
    ? { id: "antigravity-gemini", label: "Antigravity Gemini quota" }
    : { id: "antigravity", label: "Antigravity quota" };
}

/**
 * Antigravity has one sign-in, so a quota refusal has no other account to move to: the turn waits
 * for the reset agy names and runs again.
 */
export async function runAntigravityTurn(params: AntigravityTurnParams): Promise<void> {
  let waits = 0;
  for (let isRetry = false; ; isRetry = true) {
    let notice: AgyQuotaNotice;
    try {
      await params.attempt(isRetry);
      return;
    } catch (err) {
      if (params.signal.aborted) throw err;
      const refused =
        err instanceof AgyQuotaError
          ? err.notice
          : readAgyQuota(err instanceof Error ? err.message : String(err));
      if (!refused) {
        if (isAgySignedOut(err)) throw new Error(ANTIGRAVITY_SIGN_IN_MESSAGE, { cause: err });
        throw err;
      }
      notice = refused;
    }
    if (waits >= MAX_WAITS) {
      throw new Error(`Antigravity is still out of quota. ${notice.message}`);
    }

    const waitToken = `wait-${randomUUID()}`;
    const target = quotaTarget(params.model, notice.message);
    const startedAt = Date.now();
    const waitMs = (notice.resetsInMs ?? DEFAULT_COOLDOWN_MS) + RESET_SLACK_MS;
    const retry = new AbortController();
    params.setRetry(() => retry.abort());
    params.onQuotaWaitStarted({
      waitToken,
      targetAccount: target,
      resumeAt: new Date(startedAt + waitMs).toISOString(),
      startedAt: new Date(startedAt).toISOString(),
    });
    try {
      await defaultAbortableSleep(waitMs, AbortSignal.any([params.signal, retry.signal]));
      // Only a wait that ran its course counts, so retrying by hand cannot use them all up.
      waits += 1;
    } catch {
      // Cancelled or retried; the signals below say which.
    } finally {
      params.setRetry(null);
    }
    if (params.signal.aborted) {
      params.onQuotaWaitCancelled({ waitToken, reason: params.cancelReason() });
      return;
    }
    params.onQuotaWaitResumed({ waitToken, account: target });
  }
}
