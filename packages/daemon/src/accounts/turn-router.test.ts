import { describe, expect, it, vi } from "vitest";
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
  ProviderTurnFailure,
  TurnRouter,
  type AccountStoreAdapter,
  type QuotaWaitCancelReason,
} from "./turn-router.js";

function makeAccount(
  provider: ProviderId,
  id: string,
  overrides: Partial<ProviderAccount> = {},
): ProviderAccount {
  return ProviderAccountSchema.parse({
    id,
    provider,
    label: id,
    kind: id.startsWith("default-") ? "default_cli" : "isolated",
    enabled: true,
    status: "ready",
    cooldownUntil: null,
    lastError: null,
    accountHint: null,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  });
}

function createInMemoryStore(initial: AccountsState): {
  store: AccountStoreAdapter;
  state: AccountsState;
} {
  const state = structuredClone(initial);
  const store: AccountStoreAdapter = {
    getState: () => structuredClone(state),
    setAccountRuntimeStatus: async (provider, accountId, update) => {
      const pool = state.providers[provider];
      const idx = pool.accounts.findIndex((a) => a.id === accountId);
      if (idx === -1) throw new Error(`Account not found: ${accountId}`);
      const cur = pool.accounts[idx]!;
      const next: ProviderAccount = {
        ...cur,
        status: update.status as AccountStatus,
        cooldownUntil:
          update.cooldownUntil !== undefined
            ? update.cooldownUntil
            : update.status === "ready"
              ? null
              : cur.cooldownUntil,
        lastError: update.lastError !== undefined ? update.lastError : cur.lastError,
        updatedAt: new Date().toISOString(),
      };
      pool.accounts[idx] = next;
      return structuredClone(next);
    },
  };
  return { store, state };
}

describe("TurnRouter", () => {
  it("selects highest-priority ready account and automatically recovers back to #1 once cooldown expires", async () => {
    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const { store, state } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            accounts: [
              makeAccount("claude", "acc-1", {
                status: "cooldown",
                cooldownUntil: "2026-12-23T02:05:00.000Z",
              }),
              makeAccount("claude", "acc-2"),
            ],
          },
        },
      }),
    );

    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      transientRetryDelaysMs: [1, 1],
    });

    const chosen1: string[] = [];
    await router.executeTurn({
      provider: "claude",
      runAttempt: async ({ account }) => {
        chosen1.push(account.id);
        return { continuityModeUsed: "context_handoff" as ContinuityMode };
      },
    });
    expect(chosen1).toEqual(["acc-2"]);

    // Advance past acc-1's cooldownUntil -> next turn automatically returns to acc-1
    nowMs = Date.parse("2026-12-23T02:06:00.000Z");
    const chosen2: string[] = [];
    await router.executeTurn({
      provider: "claude",
      runAttempt: async ({ account }) => {
        chosen2.push(account.id);
        return { continuityModeUsed: "context_handoff" as ContinuityMode };
      },
    });
    expect(chosen2).toEqual(["acc-1"]);
    expect(state.providers.claude.accounts[0]?.status).toBe("ready");
    expect(state.providers.claude.accounts[0]?.cooldownUntil).toBeNull();
  });

  it("fails over #1 -> #2 -> #3 on quota_exhausted with single-attempt cycle guard and emits account switches", async () => {
    const nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const { store, state } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            accounts: [
              makeAccount("claude", "acc-1"),
              makeAccount("claude", "acc-2"),
              makeAccount("claude", "acc-3"),
            ],
          },
        },
      }),
    );

    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      transientRetryDelaysMs: [1, 1],
    });

    const tried: string[] = [];
    const switches: Array<{ from: string; to: string; reason: string; mode: string }> = [];

    await router.executeTurn({
      provider: "claude",
      onAccountSwitch: (ev) => {
        switches.push({
          from: ev.fromAccount.id,
          to: ev.toAccount.id,
          reason: ev.reason,
          mode: ev.continuityMode,
        });
      },
      runAttempt: async ({ account, previousAccount }) => {
        tried.push(account.id);
        if (account.id === "acc-1") {
          throw new ProviderTurnFailure({
            provider: "claude",
            message: "Hit 5h limit",
            claude: {
              rateLimitInfo: {
                status: "rejected",
                resetsAt: Math.floor(Date.parse("2026-12-23T04:00:00.000Z") / 1000),
              },
            },
          });
        }
        if (account.id === "acc-2") {
          // Missing reset timestamp -> fixed 1-hour cooldown
          throw new ProviderTurnFailure(
            {
              provider: "claude",
              message: "You've hit your usage limit",
              claude: { assistantError: "rate_limit", resultTerminalReason: "blocking_limit" },
            },
            { continuityModeUsed: "native_resume" },
          );
        }
        expect(previousAccount?.id).toBe("acc-2");
        return { continuityModeUsed: "native_resume" as ContinuityMode };
      },
    });

    expect(tried).toEqual(["acc-1", "acc-2", "acc-3"]);
    expect(switches).toEqual([
      { from: "acc-1", to: "acc-2", reason: "quota_exhausted", mode: "native_resume" },
      { from: "acc-2", to: "acc-3", reason: "quota_exhausted", mode: "native_resume" },
    ]);
    expect(state.providers.claude.accounts[0]?.status).toBe("cooldown");
    expect(state.providers.claude.accounts[0]?.cooldownUntil).toBe("2026-12-23T04:00:00.000Z");
    expect(state.providers.claude.accounts[1]?.status).toBe("cooldown");
    expect(state.providers.claude.accounts[1]?.cooldownUntil).toBe("2026-12-23T03:00:00.000Z");
    expect(state.providers.claude.accounts[2]?.status).toBe("ready");
  });

  it("prevents fallback when autoFallbackEnabled is OFF for a vendor while leaving other vendors unaffected", async () => {
    const nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const { store } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            policy: { autoFallbackEnabled: false, waitOnAllExhaustedEnabled: false },
            accounts: [makeAccount("claude", "claude-1"), makeAccount("claude", "claude-2")],
          },
          codex: {
            provider: "codex",
            policy: { autoFallbackEnabled: true, waitOnAllExhaustedEnabled: false },
            accounts: [makeAccount("codex", "codex-1"), makeAccount("codex", "codex-2")],
          },
        },
      }),
    );

    const router = new TurnRouter({ accountStore: store, now: () => nowMs });

    const claudeTried: string[] = [];
    await expect(
      router.executeTurn({
        provider: "claude",
        runAttempt: async ({ account }) => {
          claudeTried.push(account.id);
          throw new ProviderTurnFailure({
            provider: "claude",
            claude: {
              rateLimitInfo: {
                status: "rejected",
                resetsAt: Math.floor(Date.parse("2026-12-23T03:30:00.000Z") / 1000),
              },
            },
          });
        },
      }),
    ).rejects.toThrow("2026-12-23T03:30:00.000Z");
    expect(claudeTried).toEqual(["claude-1"]);

    // Codex still falls back normally
    const codexTried: string[] = [];
    await router.executeTurn({
      provider: "codex",
      runAttempt: async ({ account }) => {
        codexTried.push(account.id);
        if (account.id === "codex-1") {
          throw new ProviderTurnFailure({
            provider: "codex",
            codex: { codexErrorInfo: "usageLimitExceeded" },
          });
        }
        return { continuityModeUsed: "context_handoff" as ContinuityMode };
      },
    });
    expect(codexTried).toEqual(["codex-1", "codex-2"]);
  });

  it("handles auth_expired, transient_error retries on same account, and fatal_error immediate stop", async () => {
    const nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const { store, state } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          gemini: {
            provider: "gemini",
            accounts: [makeAccount("gemini", "g-1"), makeAccount("gemini", "g-2")],
          },
        },
      }),
    );

    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      maxTransientRetries: 2,
      transientRetryDelaysMs: [1, 1],
    });

    // 1. Transient error retries on g-1 and succeeds without touching g-2
    let g1Calls = 0;
    await router.executeTurn({
      provider: "gemini",
      runAttempt: async ({ account }) => {
        expect(account.id).toBe("g-1");
        g1Calls += 1;
        if (g1Calls < 3) {
          throw new ProviderTurnFailure({
            provider: "gemini",
            message: "503 Service Unavailable",
          });
        }
        return { continuityModeUsed: "context_handoff" as ContinuityMode };
      },
    });
    expect(g1Calls).toBe(3);

    // 2. Fatal error stops immediately without retry or fallback
    let fatalCalls = 0;
    await expect(
      router.executeTurn({
        provider: "gemini",
        runAttempt: async () => {
          fatalCalls += 1;
          throw new ProviderTurnFailure({
            provider: "gemini",
            message: "INVALID_ARGUMENT: malformed schema",
          });
        },
      }),
    ).rejects.toThrow("INVALID_ARGUMENT");
    expect(fatalCalls).toBe(1);

    // 3. auth_expired marks g-1 reauth_required and falls over to g-2
    const authTried: string[] = [];
    await router.executeTurn({
      provider: "gemini",
      runAttempt: async ({ account }) => {
        authTried.push(account.id);
        if (account.id === "g-1") {
          throw new ProviderTurnFailure({
            provider: "gemini",
            message: "UNAUTHENTICATED: invalid_grant",
          });
        }
        return { continuityModeUsed: "context_handoff" as ContinuityMode };
      },
    });
    expect(authTried).toEqual(["g-1", "g-2"]);
    expect(state.providers.gemini.accounts[0]?.status).toBe("reauth_required");
  });

  it("waits until earliest eligible cooldownUntil and auto-resumes when waitOnAllExhaustedEnabled is ON, and cancels cleanly", async () => {
    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const { store } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          codex: {
            provider: "codex",
            policy: { autoFallbackEnabled: true, waitOnAllExhaustedEnabled: true },
            accounts: [
              makeAccount("codex", "c-1", {
                status: "cooldown",
                cooldownUntil: new Date(nowMs + 120).toISOString(),
              }),
              makeAccount("codex", "c-2", {
                status: "cooldown",
                cooldownUntil: new Date(nowMs + 40).toISOString(),
              }),
            ],
          },
        },
      }),
    );

    const waitStarted: Array<{ target: string; resumeAt: string; token: string }> = [];
    const waitResumed: Array<{ accountId: string; token: string }> = [];

    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      sleep: async (ms, signal) => {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          const timer = setTimeout(() => {
            nowMs += ms;
            resolve();
          }, Math.min(ms, 20));
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    const executed: string[] = [];
    await router.executeTurn({
      provider: "codex",
      onQuotaWaitStarted: (ev) => {
        waitStarted.push({
          target: ev.targetAccount.id,
          resumeAt: ev.resumeAt,
          token: ev.waitToken,
        });
      },
      onQuotaWaitResumed: (ev) => {
        waitResumed.push({ accountId: ev.account.id, token: ev.waitToken });
      },
      runAttempt: async ({ account }) => {
        executed.push(account.id);
        return { continuityModeUsed: "context_handoff" as ContinuityMode };
      },
    });

    expect(waitStarted).toHaveLength(1);
    expect(waitStarted[0]?.target).toBe("c-2"); // earliest reset
    expect(waitResumed).toEqual([{ accountId: "c-2", token: waitStarted[0]!.token }]);
    expect(executed).toEqual(["c-2"]);

    // Now verify cancellation while waiting
    await store.setAccountRuntimeStatus("codex", "c-1", {
      status: "cooldown",
      cooldownUntil: new Date(nowMs + 60_000).toISOString(),
    });
    await store.setAccountRuntimeStatus("codex", "c-2", {
      status: "cooldown",
      cooldownUntil: new Date(nowMs + 60_000).toISOString(),
    });

    const controller = new AbortController();
    let cancelReason: QuotaWaitCancelReason | null = null;
    const cancelledPromise = router.executeTurn({
      provider: "codex",
      cancelSignal: controller.signal,
      getCancelReason: () => "new_message",
      onQuotaWaitStarted: () => {
        controller.abort();
      },
      onQuotaWaitCancelled: (ev) => {
        cancelReason = ev.reason;
      },
      runAttempt: async () => {
        throw new Error("Should not run after cancellation");
      },
    });

    const outcome = await cancelledPromise;
    expect(outcome.cancelled).toBe(true);
    expect(cancelReason).toBe("new_message");
  });

  describe("waking a quota wait when an account becomes ready", () => {
    const START = Date.parse("2026-12-23T02:00:00.000Z");
    const HOUR = 3_600_000;

    /** Sleeps until aborted, so a test that finishes proves the wait was woken, not timed out. */
    const sleepUntilAborted = (_ms: number, signal: AbortSignal) =>
      new Promise<void>((_resolve, reject) => {
        const stop = () => reject(new Error("aborted"));
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });

    function setup(
      accounts: ProviderAccount[],
      policy: { autoFallbackEnabled?: boolean } = {},
      options: { maxWaitCycles?: number } = {},
    ) {
      const { store, state } = createInMemoryStore(
        AccountsStateSchema.parse({
          providers: { claude: { provider: "claude", policy, accounts } },
        }),
      );
      const listeners = new Set<() => void>();
      const observable: AccountStoreAdapter = {
        ...store,
        setAccountRuntimeStatus: async (...args) => {
          const updated = await store.setAccountRuntimeStatus(...args);
          for (const listener of listeners) listener();
          return updated;
        },
        onStateChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      const router = new TurnRouter({
        accountStore: observable,
        now: () => START,
        sleep: sleepUntilAborted,
        ...options,
      });
      const reset = (id: string) =>
        observable.setAccountRuntimeStatus("claude", id, { status: "ready", cooldownUntil: null });
      const notify = () => {
        for (const listener of listeners) listener();
      };
      return { store: observable, state, router, listeners, reset, notify };
    }

    const cooling = (id: string, ms: number, overrides: Partial<ProviderAccount> = {}) =>
      makeAccount("claude", id, {
        status: "cooldown",
        cooldownUntil: new Date(START + ms).toISOString(),
        ...overrides,
      });

    it("resumes on the reset account before the original reset time", async () => {
      const { router, listeners, reset } = setup([cooling("acc-1", 2 * HOUR), cooling("acc-2", HOUR)]);
      const events: string[] = [];
      const outcome = await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: (ev) => {
          events.push(`wait:${ev.targetAccount.id}`);
          queueMicrotask(() => void reset("acc-1"));
        },
        onQuotaWaitResumed: (ev) => events.push(`resume:${ev.account.id}`),
        onQuotaWaitCancelled: () => events.push("cancel"),
        runAttempt: async ({ account, resumedFromWait }) => {
          events.push(`run:${account.id}:${resumedFromWait}`);
        },
      });
      expect(events).toEqual(["wait:acc-2", "resume:acc-1", "run:acc-1:true"]);
      expect(outcome.cancelled).toBe(false);
      expect(listeners.size).toBe(0);
    }, 2_000);

    it("does not miss an account that becomes ready while the wait is being announced", async () => {
      const { router, state } = setup([cooling("acc-1", HOUR)]);
      const ran: string[] = [];
      await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: () => {
          Object.assign(state.providers.claude.accounts[0]!, { status: "ready", cooldownUntil: null });
        },
        runAttempt: async ({ account }) => {
          ran.push(account.id);
        },
      });
      expect(ran).toEqual(["acc-1"]);
    }, 2_000);

    it("keeps waiting when the ready account is not eligible or the change is unrelated", async () => {
      const { router, store, listeners, reset } = setup(
        [cooling("acc-1", HOUR), cooling("acc-2", HOUR), cooling("acc-3", HOUR, { enabled: false })],
        { autoFallbackEnabled: false },
      );
      const controller = new AbortController();
      let resumed = false;
      const turn = router.executeTurn({
        provider: "claude",
        cancelSignal: controller.signal,
        onQuotaWaitResumed: () => {
          resumed = true;
        },
        runAttempt: async () => {
          throw new Error("must not run");
        },
      });
      await vi.waitFor(() => expect(listeners.size).toBe(1));
      await reset("acc-2");
      await reset("acc-3");
      await store.setAccountRuntimeStatus("claude", "acc-1", {
        status: "cooldown",
        lastError: "still limited",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(resumed).toBe(false);
      controller.abort();
      expect((await turn).cancelled).toBe(true);
      expect(listeners.size).toBe(0);
    }, 2_000);

    it.each([
      {
        name: "is disabled",
        change: (accounts: ProviderAccount[]) => {
          accounts[0]!.enabled = false;
        },
        autoFallbackEnabled: true,
      },
      {
        name: "is removed",
        change: (accounts: ProviderAccount[]) => {
          accounts.shift();
        },
        autoFallbackEnabled: true,
      },
      {
        name: "loses first place while auto-fallback is off",
        change: (accounts: ProviderAccount[]) => {
          accounts.reverse();
        },
        autoFallbackEnabled: false,
      },
    ])("waits for the next account when the one it waits for $name", async ({ change, autoFallbackEnabled }) => {
      const { router, state, listeners, reset, notify } = setup(
        [cooling("acc-1", HOUR), cooling("acc-2", 2 * HOUR)],
        { autoFallbackEnabled },
      );
      const events: string[] = [];
      await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: (ev) => {
          events.push(`wait:${ev.targetAccount.id}`);
          queueMicrotask(() => {
            if (ev.targetAccount.id === "acc-2") return void reset("acc-2");
            change(state.providers.claude.accounts);
            notify();
          });
        },
        onQuotaWaitCancelled: () => events.push("closed"),
        runAttempt: async ({ account }) => {
          events.push(`run:${account.id}`);
        },
      });
      expect(events).toEqual(["wait:acc-1", "closed", "wait:acc-2", "run:acc-2"]);
      expect(listeners.size).toBe(0);
    }, 2_000);

    it("moves to an account that turns out to reset earlier", async () => {
      const { router, state, reset, notify } = setup([
        cooling("acc-1", 2 * HOUR),
        cooling("acc-2", HOUR, { enabled: false }),
      ]);
      const waits: string[] = [];
      await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: (ev) => {
          waits.push(ev.targetAccount.id);
          queueMicrotask(() => {
            if (ev.targetAccount.id === "acc-2") return void reset("acc-2");
            state.providers.claude.accounts[1]!.enabled = true;
            notify();
          });
        },
        runAttempt: async () => undefined,
      });
      expect(waits).toEqual(["acc-1", "acc-2"]);
    }, 2_000);

    it("moves to the next account when the awaited one needs a new login", async () => {
      const { router, store, reset } = setup([cooling("acc-1", HOUR), cooling("acc-2", 2 * HOUR)]);
      const waits: string[] = [];
      await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: (ev) => {
          waits.push(ev.targetAccount.id);
          queueMicrotask(() => {
            if (ev.targetAccount.id === "acc-2") return void reset("acc-2");
            void store.setAccountRuntimeStatus("claude", "acc-1", {
              status: "reauth_required",
              cooldownUntil: null,
            });
          });
        },
        runAttempt: async () => undefined,
      });
      expect(waits).toEqual(["acc-1", "acc-2"]);
    }, 2_000);

    it("keeps the turn while another account is signing in", async () => {
      const { router, state, reset, notify, listeners } = setup([
        cooling("acc-1", HOUR),
        makeAccount("claude", "acc-2", { status: "authenticating" }),
      ]);
      const ran: string[] = [];
      const turn = router.executeTurn({
        provider: "claude",
        runAttempt: async ({ account }) => {
          ran.push(account.id);
        },
      });
      await vi.waitFor(() => expect(listeners.size).toBe(1));
      state.providers.claude.accounts[0]!.enabled = false;
      notify();
      await reset("acc-2");
      await turn;
      expect(ran).toEqual(["acc-2"]);
    }, 2_000);

    it("does not run a failed account again when a different one wakes the turn", async () => {
      const { router, store, state, reset } = setup([
        makeAccount("claude", "acc-1"),
        cooling("acc-2", HOUR),
      ]);
      const write = store.setAccountRuntimeStatus;
      // The manager skips the cooldown write while a new login for the account is starting.
      store.setAccountRuntimeStatus = async (provider, id, update) =>
        id === "acc-1" ? state.providers.claude.accounts[0]! : write(provider, id, update);
      const ran: string[] = [];
      await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: () => queueMicrotask(() => void reset("acc-2")),
        runAttempt: async ({ account }) => {
          ran.push(account.id);
          if (account.id === "acc-2" || ran.length > 2) return;
          throw new ProviderTurnFailure({
            provider: "claude",
            message: "Quota limit hit",
            claude: {
              rateLimitInfo: { status: "rejected", resetsAt: (START + 2 * HOUR) / 1000 },
            },
          });
        },
      });
      expect(ran).toEqual(["acc-1", "acc-2"]);
    }, 2_000);

    it("fails the turn when every account is disabled during the wait", async () => {
      const { router, state, notify } = setup([cooling("acc-1", HOUR)]);
      const turn = router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: () =>
          queueMicrotask(() => {
            state.providers.claude.accounts[0]!.enabled = false;
            notify();
          }),
        runAttempt: async () => undefined,
      });
      await expect(turn).rejects.toThrow("No enabled accounts available");
    }, 2_000);

    it("reports a switch when the turn resumes on an account it has not used yet", async () => {
      const { router, reset } = setup([makeAccount("claude", "acc-1"), cooling("acc-2", HOUR)]);
      const switches: string[] = [];
      await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: () => queueMicrotask(() => void reset("acc-2")),
        onAccountSwitch: (ev) =>
          switches.push(`${ev.fromAccount.id}->${ev.toAccount.id}:${ev.reason}`),
        runAttempt: async ({ account }) => {
          if (account.id === "acc-2") return;
          throw new ProviderTurnFailure({
            provider: "claude",
            message: "Quota limit hit",
            claude: {
              rateLimitInfo: { status: "rejected", resetsAt: (START + 2 * HOUR) / 1000 },
            },
          });
        },
      });
      expect(switches).toEqual(["acc-1->acc-2:quota_exhausted"]);
    }, 2_000);

    it("does not use up the wait-cycle limit when a manual retry hits the limit again", async () => {
      const { router, reset } = setup([cooling("acc-1", HOUR)], {}, { maxWaitCycles: 1 });
      let waits = 0;
      let runs = 0;
      const outcome = await router.executeTurn({
        provider: "claude",
        onQuotaWaitStarted: () => {
          waits += 1;
          queueMicrotask(() => void reset("acc-1"));
        },
        runAttempt: async () => {
          runs += 1;
          if (runs < 4) {
            throw new ProviderTurnFailure({
              provider: "claude",
              message: "Quota limit hit",
              claude: {
                rateLimitInfo: { status: "rejected", resetsAt: (START + HOUR) / 1000 },
              },
            });
          }
        },
      });
      expect({ waits, runs, cancelled: outcome.cancelled }).toEqual({
        waits: 4,
        runs: 4,
        cancelled: false,
      });
    }, 2_000);
  });

  it("emits quota_wait_cancelled instead of quota_wait_resumed if cancelled during cooldown-expiry persistence after sleep", async () => {
    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const controller = new AbortController();
    const { store } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            policy: { autoFallbackEnabled: true, waitOnAllExhaustedEnabled: true },
            accounts: [
              makeAccount("claude", "c-1", {
                status: "cooldown",
                cooldownUntil: new Date(nowMs + 50).toISOString(),
              }),
            ],
          },
        },
      }),
    );

    // Abort mid-transition while expireElapsedCooldowns persists status back to ready
    const racingStore: AccountStoreAdapter = {
      getState: () => store.getState(),
      setAccountRuntimeStatus: async (provider, accountId, update) => {
        const res = await store.setAccountRuntimeStatus(provider, accountId, update);
        if (update.status === "ready") {
          controller.abort();
        }
        return res;
      },
    };

    const router = new TurnRouter({
      accountStore: racingStore,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    let resumedFired = false;
    let cancelledReason: QuotaWaitCancelReason | null = null;
    const outcome = await router.executeTurn({
      provider: "claude",
      cancelSignal: controller.signal,
      getCancelReason: () => "user_cancel",
      onQuotaWaitResumed: () => {
        resumedFired = true;
      },
      onQuotaWaitCancelled: (ev) => {
        cancelledReason = ev.reason;
      },
      runAttempt: async () => {
        throw new Error("Should never execute after cancellation");
      },
    });

    expect(outcome.cancelled).toBe(true);
    expect(resumedFired).toBe(false);
    expect(cancelledReason).toBe("user_cancel");
  });

  it("does not emit phantom account_switched or cancelled=false when cancelled mid-failover attempt", async () => {
    const nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const controller = new AbortController();
    const { store } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            accounts: [makeAccount("claude", "c-1"), makeAccount("claude", "c-2")],
          },
        },
      }),
    );

    const router = new TurnRouter({ accountStore: store, now: () => nowMs });
    let switches = 0;

    const outcome = await router.executeTurn({
      provider: "claude",
      cancelSignal: controller.signal,
      onAccountSwitch: () => {
        switches += 1;
      },
      runAttempt: async ({ account }) => {
        if (account.id === "c-1") {
          throw new ProviderTurnFailure({
            provider: "claude",
            claude: { rateLimitInfo: { status: "rejected" } },
          });
        }
        // Simulate cancellation during c-2 attempt resolving cleanly (as provider runners do)
        controller.abort();
        return { continuityModeUsed: "native_resume" as ContinuityMode };
      },
    });

    expect(outcome.cancelled).toBe(true);
    expect(switches).toBe(0);
  });

  it("evicts freshly-recovered accounts from attemptedInCycle mid-turn and clears previousAccount after quota_wait_resumed", async () => {
    let nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const { store } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            accounts: [makeAccount("claude", "c-1"), makeAccount("claude", "c-2")],
          },
        },
      }),
    );

    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    // P2-M05: c-1 hits a 10s cooldown, while c-2 runs for 15s and hits auth_expired.
    // c-1's cooldown has now elapsed and must be evicted from attemptedInCycle and retried!
    let c1Calls = 0;
    const outcome1 = await router.executeTurn({
      provider: "claude",
      runAttempt: async ({ account }) => {
        if (account.id === "c-1") {
          c1Calls += 1;
          if (c1Calls === 1) {
            throw new ProviderTurnFailure({
              provider: "claude",
              claude: {
                rateLimitInfo: {
                  status: "rejected",
                  resetsAt: Math.floor((nowMs + 10_000) / 1000),
                },
              },
            });
          }
          return { continuityModeUsed: "native_resume" as ContinuityMode };
        }
        nowMs += 15_000;
        throw new ProviderTurnFailure({
          provider: "claude",
          claude: { assistantError: "authentication_failed" },
        });
      },
    });
    expect(outcome1.cancelled).toBe(false);
    expect(outcome1.finalAccount?.id).toBe("c-1");
    expect(c1Calls).toBe(2);

    // P2-M10: After waiting_for_quota completes (c-1 -> c-2 -> wait -> c-1),
    // recovery on c-1 must NOT emit a spurious account_switched (c-2 -> c-1).
    await store.setAccountRuntimeStatus("claude", "c-2", {
      status: "ready",
      cooldownUntil: null,
      lastError: null,
    });
    const postWaitSwitches: Array<{ from: string; to: string }> = [];
    let waited = false;
    const outcome2 = await router.executeTurn({
      provider: "claude",
      onAccountSwitch: (ev) => {
        postWaitSwitches.push({ from: ev.fromAccount.id, to: ev.toAccount.id });
      },
      onQuotaWaitResumed: () => {
        waited = true;
      },
      runAttempt: async ({ account }) => {
        if (!waited) {
          throw new ProviderTurnFailure({
            provider: "claude",
            claude: {
              rateLimitInfo: {
                status: "rejected",
                resetsAt: Math.floor((nowMs + (account.id === "c-1" ? 5_000 : 15_000)) / 1000),
              },
            },
          });
        }
        return { continuityModeUsed: "native_resume" as ContinuityMode };
      },
    });
    expect(waited).toBe(true);
    expect(outcome2.finalAccount?.id).toBe("c-1");
    // Only c-1 -> c-2 occurred during pre-wait failover; NO c-2 -> c-1 switch after quota_wait_resumed.
    expect(postWaitSwitches).toEqual([{ from: "c-1", to: "c-2" }]);
  });

  it("evicts accounts restored by a concurrent session/operator and preserves native_resume continuityMode when transient retries exhaust on failover", async () => {
    const nowMs = Date.parse("2026-12-23T02:00:00.000Z");
    const { store } = createInMemoryStore(
      AccountsStateSchema.parse({
        providers: {
          claude: {
            provider: "claude",
            accounts: [makeAccount("claude", "c-1"), makeAccount("claude", "c-2")],
          },
        },
      }),
    );

    const router = new TurnRouter({
      accountStore: store,
      now: () => nowMs,
      transientRetryDelaysMs: [1, 1],
    });

    // P3-M03: c-1 enters 1h cooldown, then another session/operator resets c-1 to ready while c-2 runs and hits auth_expired.
    let c1Calls = 0;
    const outcome = await router.executeTurn({
      provider: "claude",
      runAttempt: async ({ account }) => {
        if (account.id === "c-1") {
          c1Calls += 1;
          if (c1Calls === 1) {
            throw new ProviderTurnFailure({
              provider: "claude",
              claude: { rateLimitInfo: { status: "rejected" } },
            });
          }
          return { continuityModeUsed: "native_resume" as ContinuityMode };
        }
        // Simulate external concurrent session / operator resetCooldown restoring c-1 to ready
        await store.setAccountRuntimeStatus("claude", "c-1", {
          status: "ready",
          cooldownUntil: null,
          lastError: null,
        });
        throw new ProviderTurnFailure({
          provider: "claude",
          claude: { assistantError: "authentication_failed" },
        });
      },
    });
    expect(outcome.finalAccount?.id).toBe("c-1");
    expect(c1Calls).toBe(2);

    // P3-M08: Exhausting transient retries on failover target preserves native_resume continuityMode
    await store.setAccountRuntimeStatus("claude", "c-2", {
      status: "ready",
      cooldownUntil: null,
      lastError: null,
    });
    const recordedModes: ContinuityMode[] = [];
    await expect(
      router.executeTurn({
        provider: "claude",
        onAccountSwitch: (ev) => recordedModes.push(ev.continuityMode),
        runAttempt: async ({ account }) => {
          if (account.id === "c-1") {
            throw new ProviderTurnFailure({
              provider: "claude",
              claude: { rateLimitInfo: { status: "rejected" } },
            });
          }
          throw new ProviderTurnFailure(
            {
              provider: "claude",
              message: "HTTP 503 Service Unavailable",
              claude: { resultApiErrorStatus: 503 },
            },
            { continuityModeUsed: "native_resume" },
          );
        },
      }),
    ).rejects.toThrow(/503/);
    expect(recordedModes).toEqual(["native_resume"]);
  });
});
