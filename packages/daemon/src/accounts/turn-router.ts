import { randomUUID } from "node:crypto";
import {
  providerSupportsWeeklyReset,
  resolveProviderAccountOrder,
  type AccountSwitchReason,
  type AccountStatus,
  type AccountsState,
  type ContinuityMode,
  type ProviderAccount,
  type ProviderAccountsPool,
  type ProviderId,
  type QuotaWaitCancelReason,
  type WeeklyResetWindowLike,
} from "@gomsoon/protocol";
import {
  classifyProviderError,
  computeCooldownUntil,
  DEFAULT_COOLDOWN_MS,
  type ClassifiedProviderError,
  type ProviderFailureSignal,
} from "./error-classifier.js";

export type { QuotaWaitCancelReason };

const MAX_SET_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [250, 750] as const;
const DEFAULT_MAX_WAIT_CYCLES = 12;

export class ProviderTurnFailure extends Error {
  readonly signal: ProviderFailureSignal;
  readonly continuityModeUsed?: ContinuityMode;

  constructor(
    signal: ProviderFailureSignal,
    options?: { continuityModeUsed?: ContinuityMode; cause?: unknown },
  ) {
    super(signal.message || signal.stderr || `${signal.provider} turn failed`, {
      cause: options?.cause,
    });
    this.name = "ProviderTurnFailure";
    this.signal = signal;
    this.continuityModeUsed = options?.continuityModeUsed;
  }
}

/** The account a turn is about to use lacks the chat's model. No other model is used instead. */
export class ModelNotOnAccountError extends Error {
  readonly accountLabel: string;

  constructor(model: string, accountLabel: string, available: readonly string[] = []) {
    super(
      [
        `${model} is not available on the account in use.`,
        ...(available.length ? [`Models there: ${available.join(", ")}.`] : []),
        "Choose another model and send your message again.",
      ].join(" "),
    );
    this.name = "ModelNotOnAccountError";
    this.accountLabel = accountLabel;
  }
}

export class NoEligibleAccountError extends Error {
  readonly provider: ProviderId;
  readonly earliestResetAt: string | null;
  readonly reason: "all_cooldown" | "all_reauth_required" | "none_enabled";

  constructor(options: {
    provider: ProviderId;
    earliestResetAt: string | null;
    reason: "all_cooldown" | "all_reauth_required" | "none_enabled";
    message: string;
  }) {
    super(options.message);
    this.name = "NoEligibleAccountError";
    this.provider = options.provider;
    this.earliestResetAt = options.earliestResetAt;
    this.reason = options.reason;
  }
}

export interface AccountStoreAdapter {
  getState(): AccountsState;
  setAccountRuntimeStatus(
    provider: ProviderId,
    accountId: string,
    update: {
      status: AccountStatus;
      cooldownUntil?: string | null;
      lastError?: string | null;
      accountHint?: string | null;
    },
  ): Promise<ProviderAccount>;
  expireElapsedCooldowns?(provider: ProviderId, nowMs: number): Promise<string[]>;
  /** Calls `listener` after every committed account change. Returns the unsubscribe function. */
  onStateChange?(listener: () => void): () => void;
}

export interface TurnRouterOptions {
  accountStore: AccountStoreAdapter;
  now?: () => number;
  defaultCooldownMs?: number;
  maxTransientRetries?: number;
  transientRetryDelaysMs?: readonly number[];
  maxWaitCycles?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  sanitizeErrorMessage?: (provider: ProviderId, message: string) => string;
  getWeeklyWindows?: (provider: ProviderId) => ReadonlyMap<string, readonly WeeklyResetWindowLike[]>;
}

export interface AccountSwitchEvent {
  fromAccount: ProviderAccount;
  toAccount: ProviderAccount;
  reason: AccountSwitchReason;
  continuityMode: ContinuityMode;
  timestamp: string;
}

export interface QuotaWaitStartedEvent {
  waitToken: string;
  provider: ProviderId;
  targetAccount: ProviderAccount;
  resumeAt: string;
  startedAt: string;
}

export interface QuotaWaitCancelledEvent {
  waitToken: string;
  reason: QuotaWaitCancelReason;
}

export interface QuotaWaitResumedEvent {
  waitToken: string;
  account: ProviderAccount;
}

export interface TurnAttemptContext {
  account: ProviderAccount;
  previousAccount: ProviderAccount | null;
  switchReason: AccountSwitchReason | null;
  transientRetryIndex: number;
  resumedFromWait: boolean;
  onContinuitySelected: (mode: ContinuityMode) => void;
}

export interface TurnAttemptResult {
  continuityModeUsed?: ContinuityMode;
}

export interface ExecuteTurnParams {
  provider: ProviderId;
  workspaceKey?: string | null;
  cancelSignal?: AbortSignal;
  getCancelReason?: () => QuotaWaitCancelReason;
  onAccountSelected?: (account: ProviderAccount) => void;
  onAccountSwitch?: (event: AccountSwitchEvent) => void;
  onQuotaWaitStarted?: (event: QuotaWaitStartedEvent) => void;
  onQuotaWaitCancelled?: (event: QuotaWaitCancelledEvent) => void;
  onQuotaWaitResumed?: (event: QuotaWaitResumedEvent) => void;
  runAttempt: (ctx: TurnAttemptContext) => Promise<TurnAttemptResult | void>;
}

export interface ExecuteTurnOutcome {
  cancelled: boolean;
  finalAccount: ProviderAccount | null;
  attemptedAccountIds: string[];
  switches: number;
  waitCycles: number;
}

export async function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal.aborted) {
    throw new Error("Wait cancelled");
  }
  let remaining = ms;
  while (remaining > 0) {
    const chunk = Math.min(remaining, MAX_SET_TIMEOUT_MS);
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Wait cancelled"));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("Wait cancelled"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, chunk);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    remaining -= chunk;
  }
}

export function getEligibleAccountsForPool(
  accounts: readonly ProviderAccount[],
  autoFallbackEnabled: boolean,
): ProviderAccount[] {
  const enabled = accounts.filter((acc) => acc.enabled);
  if (enabled.length === 0) return [];
  if (!autoFallbackEnabled) {
    // When auto-fallback is OFF, strictly pin routing and wait calculation to priority #1 enabled account.
    return [enabled[0]!];
  }
  return enabled;
}

export function isCooldownExpired(account: ProviderAccount, nowMs: number): boolean {
  if (account.status !== "cooldown") return false;
  if (!account.cooldownUntil) return true;
  const parsed = Date.parse(account.cooldownUntil);
  return Number.isNaN(parsed) || parsed <= nowMs;
}

export function selectEarliestCooldownAccount(
  eligible: readonly ProviderAccount[],
  nowMs: number,
): { account: ProviderAccount; resumeAt: string; resumeAtMs: number } | null {
  let best: { account: ProviderAccount; resumeAt: string; resumeAtMs: number } | null = null;
  for (const acc of eligible) {
    if (acc.status !== "cooldown" || !acc.cooldownUntil) continue;
    const ms = Date.parse(acc.cooldownUntil);
    if (Number.isNaN(ms)) continue;
    // If already elapsed, it should be promoted to ready instead of waited on.
    if (ms <= nowMs) continue;
    if (!best || ms < best.resumeAtMs) {
      best = { account: acc, resumeAt: acc.cooldownUntil, resumeAtMs: ms };
    }
  }
  return best;
}

export class TurnRouter {
  private readonly accountStore: AccountStoreAdapter;
  private readonly now: () => number;
  private readonly defaultCooldownMs: number;
  private readonly maxTransientRetries: number;
  private readonly transientRetryDelaysMs: readonly number[];
  private readonly maxWaitCycles: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly sanitizeErrorMessage: (provider: ProviderId, message: string) => string;
  private readonly getWeeklyWindows?: (
    provider: ProviderId,
  ) => ReadonlyMap<string, readonly WeeklyResetWindowLike[]>;

  constructor(options: TurnRouterOptions) {
    this.accountStore = options.accountStore;
    this.now = options.now ?? (() => Date.now());
    this.defaultCooldownMs = options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxTransientRetries = options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES;
    this.transientRetryDelaysMs =
      options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
    this.maxWaitCycles = options.maxWaitCycles ?? DEFAULT_MAX_WAIT_CYCLES;
    this.sleep = options.sleep ?? defaultAbortableSleep;
    this.sanitizeErrorMessage =
      options.sanitizeErrorMessage ?? ((_provider, msg) => msg.slice(0, 512));
    this.getWeeklyWindows = options.getWeeklyWindows;
  }

  private resolveOrderedAccounts(
    pool: ProviderAccountsPool,
    workspaceKey?: string | null,
  ): ProviderAccount[] {
    const weeklyWindowsByAccountId =
      pool.policy.prioritizeEarliestWeeklyReset && providerSupportsWeeklyReset(pool.provider)
        ? this.getWeeklyWindows?.(pool.provider)
        : undefined;
    return resolveProviderAccountOrder(pool, workspaceKey, {
      weeklyWindowsByAccountId,
      nowMs: this.now(),
    }).accounts;
  }

  /**
   * Restores any cooldown accounts for `provider` whose `cooldownUntil <= now` back to `ready`.
   * Returns the list of restored account IDs.
   */
  async expireElapsedCooldowns(provider: ProviderId): Promise<string[]> {
    const nowMs = this.now();
    if (this.accountStore.expireElapsedCooldowns) {
      return this.accountStore.expireElapsedCooldowns(provider, nowMs);
    }
    const pool = this.accountStore.getState().providers[provider];
    const expiredIds: string[] = [];
    for (const acc of pool.accounts) {
      if (isCooldownExpired(acc, nowMs)) {
        try {
          await this.accountStore.setAccountRuntimeStatus(provider, acc.id, {
            status: "ready",
            cooldownUntil: null,
            lastError: null,
          });
          expiredIds.push(acc.id);
        } catch (err) {
          // Account may have been concurrently removed; skip it instead of aborting the turn.
          if (err instanceof Error && err.name === "AccountNotFoundError") {
            continue;
          }
          throw err;
        }
      }
    }
    return expiredIds;
  }

  /**
   * Aborts `signal` when the wait is out of date: an eligible account turned ready (e.g. after a
   * manual cooldown reset), another one now resets earlier, or the awaited one may no longer run.
   * An account that was already ready when the wait began does not count: it has been tried, and
   * waking for it again would loop without waiting.
   */
  private watchWait(
    provider: ProviderId,
    workspaceKey: string | null | undefined,
    eligibleAtStart: readonly ProviderAccount[],
    target: { account: ProviderAccount; resumeAtMs: number },
  ): { signal: AbortSignal; check: () => void; stop: () => void } {
    const readyIdsOf = (accounts: readonly ProviderAccount[]) =>
      new Set(accounts.filter((acc) => acc.status === "ready").map((acc) => acc.id));
    const woken = new AbortController();
    let knownReadyIds = readyIdsOf(eligibleAtStart);
    const check = () => {
      const pool = this.accountStore.getState().providers[provider];
      const orderedAccounts = this.resolveOrderedAccounts(pool, workspaceKey);
      const eligible = getEligibleAccountsForPool(orderedAccounts, pool.policy.autoFallbackEnabled);
      const readyIds = readyIdsOf(eligible);
      const hasNewReady = [...readyIds].some((id) => !knownReadyIds.has(id));
      knownReadyIds = readyIds;
      const earliest = selectEarliestCooldownAccount(eligible, this.now());
      const resetsEarlier = earliest !== null && earliest.resumeAtMs < target.resumeAtMs;
      const targetGone = !eligible.some(
        (acc) => acc.id === target.account.id && acc.status !== "reauth_required",
      );
      // With nothing else to wait for, waking would end the turn. A running sign-in can still save it.
      const canReplan =
        earliest !== null || !eligible.some((acc) => acc.status === "authenticating");
      if (hasNewReady || resetsEarlier || (targetGone && canReplan)) woken.abort();
    };
    const stop = this.accountStore.onStateChange?.(check) ?? (() => undefined);
    return { signal: woken.signal, check, stop };
  }

  private classifyFailure(provider: ProviderId, err: unknown): ClassifiedProviderError {
    // Its text holds model names, so it must not be read for signs of a quota or sign-in failure.
    if (err instanceof ModelNotOnAccountError) {
      return { kind: "fatal_error", message: err.message, source: "model_check" };
    }
    if (err instanceof ProviderTurnFailure) {
      return classifyProviderError({
        ...err.signal,
        provider,
        now: err.signal.now ?? new Date(this.now()),
      });
    }
    return classifyProviderError({
      provider,
      message: err instanceof Error ? err.message : String(err),
      now: new Date(this.now()),
    });
  }

  async executeTurn(params: ExecuteTurnParams): Promise<ExecuteTurnOutcome> {
    const { provider, workspaceKey } = params;
    const cancelSignal = params.cancelSignal ?? new AbortController().signal;
    const getCancelReason = params.getCancelReason ?? (() => "user_cancel" as const);

    const attemptedInCycle = new Set<string>();
    const confirmedNonReadyInCycle = new Set<string>();
    const allAttempted: string[] = [];
    let previousAccount: ProviderAccount | null = null;
    let switchReason: AccountSwitchReason | null = null;
    let switches = 0;
    let waitCycles = 0;
    let resumedFromWait = false;

    const makeOutcome = (
      cancelled: boolean,
      finalAccount: ProviderAccount | null,
    ): ExecuteTurnOutcome => ({
      cancelled,
      finalAccount,
      attemptedAccountIds: allAttempted,
      switches,
      waitCycles,
    });

    while (true) {
      if (cancelSignal.aborted) {
        return makeOutcome(true, previousAccount);
      }

      // 1. Automatically restore any accounts whose cooldown has elapsed (priority recovery)
      //    and evict newly-restored IDs from `attemptedInCycle` (including accounts restored
      //    by concurrent sessions or operator resetCooldown/reauth), bounded by maxTotalAttempts.
      const expiredIds = await this.expireElapsedCooldowns(provider);
      if (cancelSignal.aborted) {
        return makeOutcome(true, previousAccount);
      }

      const pool = this.accountStore.getState().providers[provider];
      const orderedAccounts = this.resolveOrderedAccounts(pool, workspaceKey);
      const eligible = getEligibleAccountsForPool(orderedAccounts, pool.policy.autoFallbackEnabled);
      const maxTotalAttempts = Math.max(eligible.length * (this.maxWaitCycles + 2), 24);
      if (allAttempted.length < maxTotalAttempts) {
        for (const id of expiredIds) {
          attemptedInCycle.delete(id);
          confirmedNonReadyInCycle.delete(id);
        }
        for (const acc of eligible) {
          if (acc.status === "ready" && confirmedNonReadyInCycle.has(acc.id)) {
            attemptedInCycle.delete(acc.id);
            confirmedNonReadyInCycle.delete(acc.id);
          }
        }
      }

      if (eligible.length === 0) {
        throw new NoEligibleAccountError({
          provider,
          earliestResetAt: null,
          reason: "none_enabled",
          message: `No enabled accounts available for provider '${provider}'`,
        });
      }

      // 2. Pick highest-priority eligible ready account not yet attempted in this cycle.
      const nextAccount = eligible.find(
        (acc) => acc.status === "ready" && !attemptedInCycle.has(acc.id),
      );

      if (!nextAccount) {
        // No ready account left -> check if any eligible account is in cooldown.
        const nowMs = this.now();
        const earliest = selectEarliestCooldownAccount(eligible, nowMs);

        if (!earliest) {
          const allReauth = eligible.every((acc) => acc.status === "reauth_required");
          throw new NoEligibleAccountError({
            provider,
            earliestResetAt: null,
            reason: allReauth ? "all_reauth_required" : "none_enabled",
            message: allReauth
              ? `All eligible '${provider}' accounts require re-authentication`
              : `No eligible '${provider}' accounts are ready`,
          });
        }

        if (!pool.policy.waitOnAllExhaustedEnabled) {
          throw new NoEligibleAccountError({
            provider,
            earliestResetAt: earliest.resumeAt,
            reason: "all_cooldown",
            message: `All eligible '${provider}' accounts are rate-limited. Earliest reset at ${earliest.resumeAt}`,
          });
        }

        if (waitCycles >= this.maxWaitCycles) {
          throw new NoEligibleAccountError({
            provider,
            earliestResetAt: earliest.resumeAt,
            reason: "all_cooldown",
            message: `Exceeded maximum quota wait cycles for '${provider}'. Earliest reset at ${earliest.resumeAt}`,
          });
        }

        // Enter waiting_for_quota anchored to earliest eligible cooldownUntil.
        const waitToken = `wait-${randomUUID()}`;
        const startedAt = new Date(nowMs).toISOString();
        params.onQuotaWaitStarted?.({
          waitToken,
          provider,
          targetAccount: earliest.account,
          resumeAt: earliest.resumeAt,
          startedAt,
        });

        const waitWatch = this.watchWait(provider, workspaceKey, eligible, earliest);
        const sleepSignal = AbortSignal.any([cancelSignal, waitWatch.signal]);
        try {
          // Covers an account change between reading the pool and announcing the wait.
          waitWatch.check();
          // Loop to guard against early timer wakeups before resumeAtMs.
          let sleepIterations = 0;
          while (
            this.now() < earliest.resumeAtMs &&
            sleepIterations < 8 &&
            !waitWatch.signal.aborted
          ) {
            const remainingMs = earliest.resumeAtMs - this.now();
            if (remainingMs <= 0) break;
            await this.sleep(remainingMs, sleepSignal);
            sleepIterations += 1;
          }
        } catch {
          if (cancelSignal.aborted || !waitWatch.signal.aborted) {
            const reason = getCancelReason();
            params.onQuotaWaitCancelled?.({ waitToken, reason });
            return makeOutcome(true, previousAccount);
          }
        } finally {
          waitWatch.stop();
        }

        if (cancelSignal.aborted) {
          params.onQuotaWaitCancelled?.({ waitToken, reason: getCancelReason() });
          return makeOutcome(true, previousAccount);
        }

        await this.expireElapsedCooldowns(provider);

        // Re-check cancellation after async cooldown persistence before emitting quota_wait_resumed.
        if (cancelSignal.aborted) {
          params.onQuotaWaitCancelled?.({ waitToken, reason: getCancelReason() });
          return makeOutcome(true, previousAccount);
        }

        // The limit guards against cooldowns that never clear. An early wake is an account change,
        // so repeated manual retries must not use it up and end the turn.
        const wokenEarly = waitWatch.signal.aborted && this.now() < earliest.resumeAtMs;
        if (!wokenEarly) waitCycles += 1;

        const refreshedPool = this.accountStore.getState().providers[provider];
        const refreshedOrdered = this.resolveOrderedAccounts(refreshedPool, workspaceKey);
        const refreshedEligible = getEligibleAccountsForPool(
          refreshedOrdered,
          refreshedPool.policy.autoFallbackEnabled,
        );
        // Without this check, losing the wait target would run an account that already failed.
        const recovered = refreshedEligible.find(
          (acc) =>
            acc.status === "ready" &&
            (!wokenEarly || !attemptedInCycle.has(acc.id) || confirmedNonReadyInCycle.has(acc.id)),
        );

        if (!recovered) {
          // Target account was removed/disabled/re-cooled during wait; close out waitToken before re-evaluating.
          params.onQuotaWaitCancelled?.({ waitToken, reason: getCancelReason() });
          continue;
        }

        // Start a fresh attempt cycle. After an early wake the other accounts have not recovered,
        // so only this one gets another attempt.
        for (const id of wokenEarly ? [recovered.id] : [...attemptedInCycle]) {
          attemptedInCycle.delete(id);
          confirmedNonReadyInCycle.delete(id);
        }
        // Returning to an account this turn already used is no switch: clear previousAccount and
        // switchReason so it emits no account_switched event and does not fork its own session.
        if (allAttempted.includes(recovered.id)) {
          previousAccount = null;
          switchReason = null;
        }
        resumedFromWait = true;
        params.onQuotaWaitResumed?.({
          waitToken,
          account: recovered,
        });
        continue;
      }

      // 3. Execute on `nextAccount` (with bounded transient retries on the SAME account only).
      attemptedInCycle.add(nextAccount.id);
      allAttempted.push(nextAccount.id);
      params.onAccountSelected?.(nextAccount);

      const isFailoverFromPrevious =
        previousAccount !== null &&
        previousAccount.id !== nextAccount.id &&
        switchReason !== null;
      let switchEmitted = false;
      const emitSwitchOnce = (mode: ContinuityMode) => {
        if (!isFailoverFromPrevious || switchEmitted) return;
        switchEmitted = true;
        switches += 1;
        params.onAccountSwitch?.({
          fromAccount: previousAccount!,
          toAccount: nextAccount,
          reason: switchReason!,
          continuityMode: mode,
          timestamp: new Date(this.now()).toISOString(),
        });
      };

      let attemptSucceeded = false;
      let terminalClassification: ClassifiedProviderError | null = null;
      let lastError: unknown = null;
      let lastFailureContinuityMode: ContinuityMode | undefined;
      let accountRemovedBeforeRun = false;

      for (let retryIdx = 0; retryIdx <= this.maxTransientRetries; retryIdx += 1) {
        if (cancelSignal.aborted) {
          return makeOutcome(true, nextAccount);
        }

        try {
          const result = await params.runAttempt({
            account: nextAccount,
            previousAccount: isFailoverFromPrevious ? previousAccount : null,
            switchReason: isFailoverFromPrevious ? switchReason : null,
            transientRetryIndex: retryIdx,
            resumedFromWait,
            onContinuitySelected: emitSwitchOnce,
          });
          if (cancelSignal.aborted) {
            return makeOutcome(true, nextAccount);
          }
          emitSwitchOnce(result?.continuityModeUsed ?? "context_handoff");
          attemptSucceeded = true;
          break;
        } catch (err) {
          lastError = err;
          if (cancelSignal.aborted) {
            return makeOutcome(true, nextAccount);
          }

          if (err instanceof Error && err.name === "AccountNotFoundError") {
            accountRemovedBeforeRun = true;
            break;
          }

          if (err instanceof ProviderTurnFailure && err.continuityModeUsed) {
            lastFailureContinuityMode = err.continuityModeUsed;
          }

          const classified = this.classifyFailure(provider, err);
          if (classified.kind === "transient_error" && retryIdx < this.maxTransientRetries) {
            const backoffMs =
              this.transientRetryDelaysMs[
                Math.min(retryIdx, this.transientRetryDelaysMs.length - 1)
              ] ?? 250;
            try {
              await this.sleep(backoffMs, cancelSignal);
            } catch {
              return makeOutcome(true, nextAccount);
            }
            continue;
          }

          terminalClassification = classified;
          break;
        }
      }

      if (attemptSucceeded) {
        return makeOutcome(false, nextAccount);
      }

      if (accountRemovedBeforeRun) {
        continue;
      }

      // If this failover target itself failed before calling onContinuitySelected, still record switch if failover ran.
      if (isFailoverFromPrevious && !switchEmitted) {
        emitSwitchOnce(lastFailureContinuityMode ?? "context_handoff");
      }

      // 4. Handle terminal failure classification on `nextAccount`.
      const classified = terminalClassification!;
      const safeErrorMsg = this.sanitizeErrorMessage(provider, classified.message);
      if (classified.kind === "quota_exhausted") {
        const nowMs = this.now();
        const cooldownUntil = computeCooldownUntil(
          classified.resetAt,
          nowMs,
          this.defaultCooldownMs,
        );
        try {
          const updated = await this.accountStore.setAccountRuntimeStatus(provider, nextAccount.id, {
            status: "cooldown",
            cooldownUntil,
            lastError: safeErrorMsg,
          });
          if (updated.status !== "ready") {
            confirmedNonReadyInCycle.add(nextAccount.id);
          }
        } catch (err) {
          if (!(err instanceof Error && err.name === "AccountNotFoundError")) {
            throw err;
          }
        }
        previousAccount = nextAccount;
        switchReason = "quota_exhausted";
        resumedFromWait = false;
        continue;
      }

      if (classified.kind === "auth_expired") {
        try {
          const updated = await this.accountStore.setAccountRuntimeStatus(provider, nextAccount.id, {
            status: "reauth_required",
            cooldownUntil: null,
            lastError: safeErrorMsg,
          });
          if (updated.status !== "ready") {
            confirmedNonReadyInCycle.add(nextAccount.id);
          }
        } catch (err) {
          if (!(err instanceof Error && err.name === "AccountNotFoundError")) {
            throw err;
          }
        }
        previousAccount = nextAccount;
        switchReason = "auth_expired";
        resumedFromWait = false;
        continue;
      }

      // transient_error (after exhausting bounded same-account retries) or fatal_error -> stop immediately, NO fallback!
      throw lastError instanceof Error ? lastError : new Error(safeErrorMsg);
    }
  }
}
