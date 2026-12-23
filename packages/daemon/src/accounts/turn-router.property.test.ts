import { describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  ProviderAccountSchema,
  type AccountStatus,
  type AccountsState,
  type ContinuityMode,
  type ProviderAccount,
  type ProviderId,
} from "@gomsoon/protocol";
import {
  getEligibleAccountsForPool,
  NoEligibleAccountError,
  ProviderTurnFailure,
  TurnRouter,
  type AccountStoreAdapter,
  type QuotaWaitCancelReason,
} from "./turn-router.js";

/**
 * Seeded xorshift32 PRNG for deterministic property-based state-machine verification.
 */
class SeededRng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }
  nextUint32(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state;
  }
  int(min: number, maxInclusive: number): number {
    return min + (this.nextUint32() % (maxInclusive - min + 1));
  }
  bool(probability = 0.5): boolean {
    return this.nextUint32() / 0xffffffff < probability;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
}

type FaultMode =
  | "success"
  | "quota_with_reset"
  | "quota_no_reset"
  | "auth_expired"
  | "transient_error"
  | "fatal_error";

export interface PropertyRunStats {
  scenarios: number;
  turnsExecuted: number;
  autoFallbackOffTurns: number;
  failoverSwitches: number;
  waitStarted: number;
  waitResumed: number;
  waitCancelled: number;
  transientRetries: number;
  fatalStops: number;
  authExpiredMarks: number;
  priorityRecoveries: number;
  manualResets: number;
  earlyResumes: number;
}

export async function runTurnRouterPropertySuite(options: {
  numScenarios: number;
  seed?: number;
  /** Randomly turns an account ready while a turn waits, as "Retry now" or a re-login would. */
  manualResetsDuringWait?: boolean;
  createRouter?: (store: AccountStoreAdapter, now: () => number, sleep: (ms: number, signal: AbortSignal) => Promise<void>) => TurnRouter;
}): Promise<PropertyRunStats> {
  const rng = new SeededRng(options.seed ?? 20261223);
  const stats: PropertyRunStats = {
    scenarios: 0,
    turnsExecuted: 0,
    autoFallbackOffTurns: 0,
    failoverSwitches: 0,
    waitStarted: 0,
    waitResumed: 0,
    waitCancelled: 0,
    transientRetries: 0,
    fatalStops: 0,
    authExpiredMarks: 0,
    priorityRecoveries: 0,
    manualResets: 0,
    earlyResumes: 0,
  };

  for (let s = 0; s < options.numScenarios; s += 1) {
    stats.scenarios += 1;
    const provider: ProviderId = rng.pick(["claude", "codex", "gemini"] as const);
    let nowMs = Date.parse("2026-12-23T00:00:00.000Z") + s * 10_000;
    const accountCount = rng.int(1, 4);
    const autoFallbackEnabled = rng.bool(0.65);
    const waitOnAllExhaustedEnabled = rng.bool(0.6);

    const accounts: ProviderAccount[] = [];
    for (let i = 0; i < accountCount; i += 1) {
      const enabled = i === 0 ? rng.bool(0.85) : rng.bool(0.8);
      const initStatus = rng.pick(["ready", "ready", "cooldown_future", "cooldown_past", "reauth_required"] as const);
      const status: AccountStatus =
        initStatus === "cooldown_future" || initStatus === "cooldown_past"
          ? "cooldown"
          : initStatus;
      const cooldownUntil =
        initStatus === "cooldown_future"
          ? new Date(nowMs + rng.int(5_000, 120_000)).toISOString()
          : initStatus === "cooldown_past"
            ? new Date(nowMs - rng.int(1_000, 60_000)).toISOString()
            : null;
      accounts.push(
        ProviderAccountSchema.parse({
          id: `${provider}-${i + 1}`,
          provider,
          label: `${provider} #${i + 1}`,
          kind: i === 0 ? "default_cli" : "isolated",
          enabled,
          status,
          cooldownUntil,
          lastError: null,
          accountHint: null,
          createdAt: "2026-12-23T00:00:00.000Z",
          updatedAt: "2026-12-23T00:00:00.000Z",
        }),
      );
    }

    const state: AccountsState = AccountsStateSchema.parse({
      version: 1,
      providers: {
        claude: { provider: "claude", accounts: [] },
        codex: { provider: "codex", accounts: [] },
        gemini: { provider: "gemini", accounts: [] },
        [provider]: {
          provider,
          policy: { autoFallbackEnabled, waitOnAllExhaustedEnabled },
          accounts,
        },
      },
    });

    const listeners = new Set<() => void>();
    const store: AccountStoreAdapter = {
      onStateChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getState: () => structuredClone(state),
      setAccountRuntimeStatus: async (prov, accountId, update) => {
        const pool = state.providers[prov];
        const idx = pool.accounts.findIndex((a) => a.id === accountId);
        if (idx === -1) throw new Error(`Missing account ${accountId}`);
        const cur = pool.accounts[idx]!;
        const next: ProviderAccount = {
          ...cur,
          status: update.status,
          cooldownUntil:
            update.cooldownUntil !== undefined
              ? update.cooldownUntil
              : update.status === "ready"
                ? null
                : cur.cooldownUntil,
          lastError: update.lastError !== undefined ? update.lastError : cur.lastError,
          updatedAt: new Date(nowMs).toISOString(),
        };
        pool.accounts[idx] = next;
        for (const listener of listeners) listener();
        return structuredClone(next);
      },
    };

    const virtualSleep = async (ms: number, signal: AbortSignal): Promise<void> => {
      if (signal.aborted) throw new Error("aborted");
      // Router transient-retry pauses also sleep, so only a pause with a watcher is a quota wait.
      if (options.manualResetsDuringWait && listeners.size > 0 && rng.bool(0.6)) {
        const target = rng.pick(state.providers[provider].accounts);
        stats.manualResets += 1;
        await store.setAccountRuntimeStatus(provider, target.id, { status: "ready" });
        if (signal.aborted) throw new Error("aborted");
      }
      nowMs += ms;
      if (signal.aborted) throw new Error("aborted");
    };

    const maxTransientRetries = 2;
    const router = options.createRouter
      ? options.createRouter(store, () => nowMs, virtualSleep)
      : new TurnRouter({
          accountStore: store,
          now: () => nowMs,
          defaultCooldownMs: 60_000,
          maxTransientRetries,
          transientRetryDelaysMs: [1, 1],
          maxWaitCycles: 3,
          sleep: virtualSleep,
        });

    const turnsInScenario = rng.int(1, 3);
    for (let t = 0; t < turnsInScenario; t += 1) {
      stats.turnsExecuted += 1;
      if (t > 0) {
        // Advance clock randomly between turns to exercise priority recovery
        nowMs += rng.pick([0, 30_000, 180_000]);
      }

      const poolBefore = store.getState().providers[provider];
      const eligibleBefore = getEligibleAccountsForPool(
        poolBefore.accounts,
        poolBefore.policy.autoFallbackEnabled,
      );
      const priority1Before = eligibleBefore[0] ?? null;
      const priority1ShouldRecover =
        priority1Before !== null &&
        priority1Before.status === "cooldown" &&
        priority1Before.cooldownUntil !== null &&
        Date.parse(priority1Before.cooldownUntil) <= nowMs;

      if (!poolBefore.policy.autoFallbackEnabled) {
        stats.autoFallbackOffTurns += 1;
      }

      // Generate deterministic per-account fault scripts for this turn
      const faultByAccount = new Map<string, FaultMode>();
      for (const acc of poolBefore.accounts) {
        faultByAccount.set(
          acc.id,
          rng.pick([
            "success",
            "quota_with_reset",
            "quota_no_reset",
            "auth_expired",
            "transient_error",
            "fatal_error",
          ] as const),
        );
      }

      const cancelDuringWait = rng.bool(0.35);
      const cancelReason: QuotaWaitCancelReason = rng.pick([
        "user_cancel",
        "new_message",
        "daemon_restart",
      ] as const);
      const controller = new AbortController();

      const attemptedInCurrentPass = new Set<string>();
      const attemptLog: Array<{ accountId: string; retryIdx: number; resumed: boolean }> = [];
      let waitCancelledToken: string | null = null;
      let lastStartedWaitToken: string | null = null;
      let waitResumeAtMs = 0;
      let abortedAfterCancel = false;
      let switchesThisTurn = 0;
      let hitFatal = false;
      let hitTransientExhausted = false;
      let sawWaitStarted = false;

      let thrownErr: unknown = null;
      try {
        await router.executeTurn({
          provider,
          cancelSignal: controller.signal,
          getCancelReason: () => cancelReason,
          onAccountSwitch: (ev) => {
            switchesThisTurn += 1;
            stats.failoverSwitches += 1;
            // P1: Never switch when autoFallbackEnabled is false
            expect(poolBefore.policy.autoFallbackEnabled).toBe(true);
            expect(ev.fromAccount.id).not.toBe(ev.toAccount.id);
          },
          onQuotaWaitStarted: (ev) => {
            sawWaitStarted = true;
            stats.waitStarted += 1;
            lastStartedWaitToken = ev.waitToken;
            waitResumeAtMs = Date.parse(ev.resumeAt);

            // P6: Must never start wait when waitOnAllExhaustedEnabled is false
            expect(poolBefore.policy.waitOnAllExhaustedEnabled).toBe(true);

            // P1: When autoFallbackEnabled is OFF, wait MUST target pinned #1 only
            if (!poolBefore.policy.autoFallbackEnabled && priority1Before) {
              expect(ev.targetAccount.id).toBe(priority1Before.id);
            }

            // P6: Target resumeAt must be the earliest future cooldown among eligible accounts
            const currentPool = store.getState().providers[provider];
            const curEligible = getEligibleAccountsForPool(
              currentPool.accounts,
              currentPool.policy.autoFallbackEnabled,
            );
            const futureCooldowns = curEligible
              .filter((a) => a.status === "cooldown" && a.cooldownUntil !== null)
              .map((a) => Date.parse(a.cooldownUntil!))
              .filter((ms) => ms > nowMs);
            expect(futureCooldowns.length).toBeGreaterThan(0);
            expect(Date.parse(ev.resumeAt)).toBe(Math.min(...futureCooldowns));

            if (cancelDuringWait) {
              controller.abort();
            }
          },
          onQuotaWaitCancelled: (ev) => {
            stats.waitCancelled += 1;
            waitCancelledToken = ev.waitToken;
            expect(ev.waitToken).toBe(lastStartedWaitToken);
            expect(ev.reason).toBe(cancelReason);
          },
          onQuotaWaitResumed: (ev) => {
            stats.waitResumed += 1;
            if (nowMs < waitResumeAtMs) stats.earlyResumes += 1;
            // P7: A wait ends only for an account that is ready and allowed to run.
            const pool = store.getState().providers[provider];
            const runnable = getEligibleAccountsForPool(
              pool.accounts,
              pool.policy.autoFallbackEnabled,
            ).filter((a) => a.status === "ready");
            expect(runnable.map((a) => a.id)).toContain(ev.account.id);
            attemptedInCurrentPass.clear();
          },
          runAttempt: async ({ account, transientRetryIndex, resumedFromWait }) => {
            if (waitCancelledToken !== null) {
              abortedAfterCancel = true;
            }

            // P1: When autoFallbackEnabled is OFF, ONLY priority #1 enabled account may ever execute
            if (!poolBefore.policy.autoFallbackEnabled && priority1Before) {
              expect(account.id).toBe(priority1Before.id);
            }

            // P2: Single-attempt cycle guard (within a pass, same account only repeats for transient retries)
            if (transientRetryIndex === 0) {
              expect(attemptedInCurrentPass.has(account.id)).toBe(false);
              attemptedInCurrentPass.add(account.id);
            } else {
              stats.transientRetries += 1;
            }

            // P4: Priority recovery check on very first attempt of the turn
            if (attemptLog.length === 0 && priority1ShouldRecover && priority1Before) {
              expect(account.id).toBe(priority1Before.id);
              stats.priorityRecoveries += 1;
            }

            attemptLog.push({
              accountId: account.id,
              retryIdx: transientRetryIndex,
              resumed: resumedFromWait,
            });

            // Once resumed from wait, succeed cleanly to check auto-resume progress
            if (resumedFromWait) {
              return { continuityModeUsed: "context_handoff" as ContinuityMode };
            }

            const fault = faultByAccount.get(account.id) ?? "success";
            if (fault === "success") {
              return { continuityModeUsed: "context_handoff" as ContinuityMode };
            }
            if (fault === "quota_with_reset") {
              const futureSec = Math.floor((nowMs + rng.int(10_000, 90_000)) / 1000);
              throw new ProviderTurnFailure({
                provider,
                message: "Quota limit hit",
                ...(provider === "claude"
                  ? { claude: { rateLimitInfo: { status: "rejected", resetsAt: futureSec } } }
                  : provider === "codex"
                    ? { codex: { codexErrorInfo: "usageLimitExceeded", resetsAt: futureSec } }
                    : { gemini: { acpErrorCode: 429 }, message: "RESOURCE_EXHAUSTED reset after 20s" }),
              });
            }
            if (fault === "quota_no_reset") {
              throw new ProviderTurnFailure({
                provider,
                message: "Quota exhausted",
                ...(provider === "claude"
                  ? { claude: { assistantError: "rate_limit" } }
                  : provider === "codex"
                    ? { codex: { codexErrorInfo: "usageLimitExceeded" } }
                    : { exitCode: 173 }),
              });
            }
            if (fault === "auth_expired") {
              stats.authExpiredMarks += 1;
              throw new ProviderTurnFailure({
                provider,
                message: "401 Unauthorized: token_expired",
              });
            }
            if (fault === "transient_error") {
              if (transientRetryIndex >= maxTransientRetries) {
                hitTransientExhausted = true;
              }
              throw new ProviderTurnFailure({
                provider,
                message: "503 Service Unavailable",
              });
            }
            hitFatal = true;
            stats.fatalStops += 1;
            throw new ProviderTurnFailure({
              provider,
              message: "INVALID_ARGUMENT: malformed request",
            });
          },
        });
      } catch (err) {
        thrownErr = err;
      }

      // P8: A finished turn leaves no account watcher behind.
      expect(listeners.size).toBe(0);

      // P6: No attempt may execute after quota wait was cancelled
      expect(abortedAfterCancel).toBe(false);

      // P3: Fatal error stops immediately on that account (no subsequent account switch after fatal)
      if (hitFatal) {
        expect(thrownErr).toBeTruthy();
        const lastAttempt = attemptLog.at(-1);
        expect(lastAttempt?.retryIdx).toBe(0);
      }

      // P3: Transient error retries on same account up to maxTransientRetries without falling back after it
      if (hitTransientExhausted) {
        expect(thrownErr).toBeTruthy();
        const lastAcc = attemptLog.at(-1)?.accountId;
        const retriesOnLast = attemptLog.filter((a) => a.accountId === lastAcc);
        expect(retriesOnLast.length).toBe(maxTransientRetries + 1);
      }

      // P6: If waitOnAllExhaustedEnabled is false, wait must never start, and all_cooldown error must cite earliest reset
      if (!poolBefore.policy.waitOnAllExhaustedEnabled) {
        expect(sawWaitStarted).toBe(false);
        if (thrownErr instanceof NoEligibleAccountError && thrownErr.reason === "all_cooldown") {
          expect(thrownErr.earliestResetAt).toBeTruthy();
          expect(thrownErr.message).toContain(thrownErr.earliestResetAt!);
        }
      }

      // P5: Verify auth_expired accounts ended up reauth_required with null cooldownUntil
      const poolAfter = store.getState().providers[provider];
      for (const acc of poolAfter.accounts) {
        if (acc.status === "reauth_required") {
          expect(acc.cooldownUntil).toBeNull();
        }
      }

      if (!poolBefore.policy.autoFallbackEnabled) {
        expect(switchesThisTurn).toBe(0);
      }
    }
  }

  return stats;
}

describe("TurnRouter state-machine formal property verification", () => {
  it("holds invariants P1-P6 across 300 randomized multi-turn scenarios with full rule coverage", async () => {
    const stats = await runTurnRouterPropertySuite({ numScenarios: 300, seed: 20261223 });

    // Confirm every rule/transition was actively exercised (per formal-verification §5)
    expect(stats.scenarios).toBe(300);
    expect(stats.turnsExecuted).toBeGreaterThan(400);
    expect(stats.autoFallbackOffTurns).toBeGreaterThan(50);
    expect(stats.failoverSwitches).toBeGreaterThan(50);
    expect(stats.waitStarted).toBeGreaterThan(20);
    expect(stats.waitResumed).toBeGreaterThan(10);
    expect(stats.waitCancelled).toBeGreaterThan(5);
    expect(stats.transientRetries).toBeGreaterThan(20);
    expect(stats.fatalStops).toBeGreaterThan(20);
    expect(stats.authExpiredMarks).toBeGreaterThan(20);
    expect(stats.priorityRecoveries).toBeGreaterThan(10);
  });

  it("holds the same invariants when accounts turn ready in the middle of a wait", async () => {
    const stats = await runTurnRouterPropertySuite({
      numScenarios: 300,
      seed: 20261224,
      manualResetsDuringWait: true,
    });
    expect(stats.manualResets).toBeGreaterThan(20);
    expect(stats.earlyResumes).toBeGreaterThan(10);
    expect(stats.waitResumed).toBeGreaterThan(10);
    expect(stats.waitCancelled).toBeGreaterThan(5);
  });
});
