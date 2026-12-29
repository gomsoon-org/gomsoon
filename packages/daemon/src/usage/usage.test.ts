import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AccountsStateSchema, DaemonConfigSchema, UsageSnapshotSchema, type ProviderAccount } from "@gomsoon/protocol";
import { AccountManager } from "../accounts/manager.js";
import { agyLimits, claudeLimits, codexLimits, terminalLimits } from "./readings.js";
import { probe, UsageProbeAuthError } from "./probe.js";
import { forecast, UsageService } from "./service.js";

const homes: string[] = [];
async function home() {
  const dir = await mkdtemp(join(tmpdir(), "gm-usage-"));
  homes.push(dir);
  return dir;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true });
});
const account = (id: string): ProviderAccount => ({
  id,
  provider: "codex",
  label: "Private name",
  kind: "default_cli",
  enabled: true,
  status: "ready",
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date().toISOString(),
  cooldownUntil: null,
  lastError: null,
  accountHint: "private address",
});
const report = (usedPercent: number) => ({
  rateLimits: { primary: { usedPercent, windowDurationMins: 10080, resetsAt: 2000000000 }, secondary: null },
});

it("uses the reported duration, deduplicates common limits and preserves zero remaining", () => {
  expect(codexLimits({ ...report(100), rateLimitsByLimitId: { codex: report(100).rateLimits } })).toEqual([
    { id: "codex:10080", label: "Weekly", remaining: 0, periodMinutes: 10080, resetsAt: 2000000000000 },
  ]);
  expect(codexLimits(report(-1))).toEqual([]);
  expect(claudeLimits({ status: "allowed" })).toEqual([]);
  expect(
    claudeLimits({ unifiedWindows: { five_hour: { utilization: 0.75 }, seven_day: { utilization: 0 } } }).map(
      (w) => w.remaining,
    ),
  ).toEqual([25, 100]);
});

it("preserves separate Antigravity pools without inventing a reset", () => {
  const buckets = ["gemini-5h", "3p-5h"].map((id) => ({ id, remaining_fraction: 0.317, window: "5h" }));
  const limits = agyLimits({ command: { data: { groups: [{ buckets }] } } });
  expect(limits.map((w) => w.id)).toEqual(["gemini-5h", "3p-5h"]);
  expect(limits[0]).toMatchObject({ remaining: 31.7, resetsAt: null, periodMinutes: 300 });
});

it("reads only named CLI quotas and keeps model-specific limits separate", () => {
  const now = new Date(2026, 11, 27, 15, 0).getTime();
  const rows = terminalLimits(
    "claude",
    "Current session\n 14% used Resets 10pm (Local)\nCurrent week (all models) 37% used Resets Jan 1, 2027 at 2pm (Local) Current week (Fable) 0% used",
    now,
  );
  expect(rows.map((w) => w.remaining)).toEqual([86, 63, 100]);
  expect(rows[0]?.resetsAt).toBe(new Date(2026, 11, 27, 22).getTime());
  expect(rows[1]?.resetsAt).toBe(new Date(2027, 0, 1, 14).getTime());
  expect(
    terminalLimits("gemini", "Context 43% Model usage Pro ███ 20% Resets: 2h 3m Flash Lite █ 3%", now).map(
      (w) => w.remaining,
    ),
  ).toEqual([80, 97]);
  expect(terminalLimits("gemini", "Pro 91% context", now)).toEqual([]);
});

it("forecasts only within a continuous reset cycle with a sustained decline", () => {
  const p = (min: number, remaining: number, reset = 120) => ({
    at: min * 60000,
    remaining,
    resetsAt: reset * 60000,
  });
  expect(forecast([p(0, 100), p(10, 50)])).toBe(20 * 60000);
  expect(forecast([p(0, 100), p(10, 99)])).toBeNull();
  expect(forecast([p(0, 100), p(10, 50, 360)])).toBeNull();
  expect(forecast([p(0, 100), p(75, 10)])).toBeNull();
});

it("coalesces probes, isolates accounts, and persists only quota readings", async () => {
  const dir = await home();
  const accounts = [account("one"), account("two")];
  const load = vi.fn(async (a: ProviderAccount) => codexLimits(report(a.id === "one" ? 20 : 90)));
  const service = new UsageService(dir, () => accounts, load);
  const [snapshot, paired] = await Promise.all([service.snapshot(), service.snapshot(true, true)]);
  expect(load).toHaveBeenCalledTimes(2);
  expect(UsageSnapshotSchema.parse(snapshot).accounts.map((a) => a.windows[0]?.remaining)).toEqual([80, 10]);
  expect(paired.accounts[0]?.accountId).not.toBe("one");
  expect(JSON.stringify(paired)).not.toContain("Private name");
  await service.close();
  const disk = await readFile(join(dir, "usage.json"), "utf8");
  expect(disk).not.toContain("Private name");
  expect(disk).not.toContain("private address");
  accounts[1]!.accountHint = "different login";
  const restored = new UsageService(
    dir,
    () => accounts,
    async () => {
      throw new Error("offline");
    },
  );
  await restored.restore();
  const next = await restored.snapshot();
  expect(next.accounts[0]).toMatchObject({ status: "stale", windows: [{ remaining: 80 }] });
  expect(next.accounts[1]).toMatchObject({ status: "unavailable", windows: [] });
  await restored.close();
});

it("does not overwrite a newer event with a late poll or expose a disabled account", async () => {
  const dir = await home();
  const a = account("one");
  let clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const service = new UsageService(
    dir,
    () => [a],
    async () => codexLimits(report(20)),
  );
  const request = service.snapshot();
  clock += 5000;
  service.observe("codex", a.id, report(45));
  expect((await request).accounts[0]?.windows[0]?.remaining).toBe(55);
  a.enabled = false;
  expect((await service.snapshot()).accounts[0]).toMatchObject({ status: "disconnected", windows: [] });
  await service.close();
});

it("runs Antigravity usage with the isolated home and no ACP-only flags", async () => {
  const dir = await home();
  const script = `
    const args = process.argv.slice(1);
    if (args.join(" ") !== "--no-server usage --json" || process.env.HOME !== process.env.EXPECTED) process.exit(1);
    console.log(JSON.stringify({command:{data:{groups:[{buckets:[
      {id:"gemini-5h",window:"5h",remaining_fraction:0.55}
    ]}]}}}));
  `;
  const result = await probe(
    {
      provider: "antigravity",
      command: process.execPath,
      args: [
        "-e",
        script,
        "--",
        "--no-server",
        "acp",
        "--stdio",
        "--gemini-dir",
        dir,
        "--app-data-dir",
        "antigravity-cli",
      ],
      env: { HOME: dir, EXPECTED: dir },
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt",
    },
    AbortSignal.timeout(5000),
  );
  expect(result).toMatchObject([{ id: "gemini-5h", remaining: 55 }]);
});

it("throws UsageProbeAuthError on Antigravity eligibility failure without leaking verification URLs", async () => {
  const dir = await home();
  const script = `
    console.error("Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\\nhttps://accounts.google.com/v3/signin/continue?plt=SENSITIVE");
    process.exit(1);
  `;
  await expect(
    probe(
      {
        provider: "antigravity",
        command: process.execPath,
        args: ["-e", script, "--", "--no-server", "acp", "--stdio"],
        env: { HOME: dir },
        supportsAppendSystemPrompt: false,
        systemPromptDelivery: "prepend_first_prompt",
      },
      AbortSignal.timeout(5000),
    ),
  ).rejects.toThrowError(new UsageProbeAuthError("Verify your account to continue."));
});

it("marks Antigravity reauth_required on verification error, strips error in anonymous mode, and recovers on manual refresh", async () => {
  const dir = await home();
  const agy: ProviderAccount = {
    ...account("agy-bear"),
    provider: "antigravity",
    label: "bear",
    accountHint: "bear@example.com",
  };
  let verified = false;
  const onAuthChange = vi.fn((a: ProviderAccount, next: { status: "ready" | "reauth_required"; error: string | null }) => {
    a.status = next.status;
    a.lastError = next.error;
  });
  const load = vi.fn(async () => {
    if (!verified) throw new UsageProbeAuthError("Verify your account to continue.");
    return agyLimits({
      command: { data: { groups: [{ buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 1 }] }] } },
    });
  });
  let clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const service = new UsageService(dir, () => [agy], load, onAuthChange);

  const first = await service.snapshot();
  expect(onAuthChange).toHaveBeenCalledWith(agy, {
    status: "reauth_required",
    error: "Verify your account to continue.",
  });
  expect(UsageSnapshotSchema.parse(first).accounts[0]).toMatchObject({
    status: "reauth_required",
    error: "Verify your account to continue.",
    windows: [],
  });

  const anon = await service.snapshot(false, true);
  expect(anon.accounts[0]?.status).toBe("reauth_required");
  expect(anon.accounts[0]?.error).toBeUndefined();
  expect(JSON.stringify(anon)).not.toContain("Verify your account");

  // Strips raw URLs from lastError before returning to UI.
  agy.lastError = "Sign in at https://accounts.google.com/v3/signin?plt=SECRET_TOKEN to continue.";
  const sanitized = await service.snapshot(false, false);
  expect(sanitized.accounts[0]?.error).toBe("Sign in at to continue.");
  expect(sanitized.accounts[0]?.error).not.toContain("SECRET_TOKEN");
  agy.lastError = "Verify your account to continue.";

  // Auto-poll does not re-probe a reauth_required account.
  clock += 20 * 60_000;
  await service.snapshot(false);
  expect(load).toHaveBeenCalledTimes(1);

  // Manual refresh re-probes enabled reauth_required Antigravity account and restores ready.
  verified = true;
  const recovered = await service.snapshot(true);
  expect(load).toHaveBeenCalledTimes(2);
  expect(onAuthChange).toHaveBeenLastCalledWith(agy, { status: "ready", error: null });
  expect(recovered.accounts[0]).toMatchObject({
    status: "ready",
    windows: [{ id: "gemini-5h", remaining: 100 }],
  });
  await service.close();
});

it.each([false, true])("refreshes just the selected account (paired=%s)", async (paired) => {
  const accounts = [account("one"), account("two")];
  const load = vi.fn(async () => codexLimits(report(25)));
  const service = new UsageService(await home(), () => accounts, load);
  const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  const initial = await service.snapshot(false, paired);
  const target = initial.accounts[1]!;
  load.mockClear();
  now.mockReturnValue(1_800_001_000_000);
  await service.snapshot({ ...target, accountId: "missing" }, paired);
  await service.snapshot({ ...target, provider: "claude" }, paired);
  if (paired) await service.snapshot({ ...target, accountId: "two" }, true);
  expect(load).not.toHaveBeenCalled();
  await service.snapshot(target, paired);
  expect(load).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledWith(accounts[1], expect.any(AbortSignal));
  await service.snapshot(true, paired);
  expect(load).toHaveBeenCalledTimes(2);
  await service.close();
});

// The new weekly window ends at 2_000_000_000 seconds in report().
const pollAt = 2_000_000_000_000 - 7 * 86_400_000;
const previousReset = new Date(pollAt + 6 * 86_400_000).toISOString();

it("releases a Codex wait when a fresh weekly quota replaces the exhausted window", async () => {
  const dir = await home();
  vi.spyOn(Date, "now").mockReturnValue(pollAt);
  const a = account("one");
  a.status = "cooldown";
  a.updatedAt = new Date(pollAt - 60_000).toISOString();
  a.cooldownUntil = previousReset;
  const service = new UsageService(
    dir,
    () => [a],
    async () => codexLimits(report(0)),
    (_, next) => { a.status = next.status; },
  );
  try {
    const snapshot = await service.snapshot();
    expect(snapshot.accounts[0]?.windows[0]?.remaining).toBe(100);
    expect(a.status).toBe("ready");
  } finally {
    await service.close();
  }
});

it.each(["empty", "same window", "other pool", "late poll", "missing reset", "short wait"] as const)(
  "preserves the Codex cooldown on an inconclusive reading: %s",
  async (scenario) => {
    const dir = await home();
    const a = account("one");
    a.status = "cooldown";
    a.updatedAt = new Date(pollAt - 60_000).toISOString();
    a.cooldownUntil = scenario === "same window" ? new Date(2_000_000_000_000).toISOString() : previousReset;
    const rows = codexLimits(report(0));
    if (scenario === "short wait") {
      a.cooldownUntil = new Date(pollAt + 60_000).toISOString();
      rows[0]!.resetsAt = pollAt + 3 * 86_400_000;
    }
    if (scenario === "empty") rows.push({ ...rows[0]!, id: "codex:300", periodMinutes: 300, remaining: 0 });
    if (scenario === "other pool") rows[0]!.id = "other:10080";
    if (scenario === "missing reset") rows[0]!.resetsAt = null;
    let now = pollAt;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const service = new UsageService(dir, () => [a], async () => rows, (_, next) => { a.status = next.status; });
    const pending = service.snapshot();
    if (scenario === "late poll") {
      now += 1000;
      service.observe("codex", a.id, report(100));
    }
    await pending;
    await service.close();
    expect(a.status).toBe("cooldown");
  },
);

it("does not clear a newer cooldown with an earlier Codex probe", async () => {
  const homeDir = await home();
  const a = account("default-codex");
  a.status = "cooldown";
  a.cooldownUntil = previousReset;
  const state = AccountsStateSchema.parse({});
  state.providers.codex.accounts = [a];
  await writeFile(join(homeDir, "accounts.json"), JSON.stringify(state));
  const manager = await AccountManager.create({
    homeDir,
    getConfig: () => DaemonConfigSchema.parse({}),
    autoDiscoverOnStart: false,
  });
  try {
    const newer = await manager.setAccountRuntimeStatus("codex", a.id, {
      status: "cooldown",
      cooldownUntil: new Date(2000000000000).toISOString(),
    });
    await manager.resetCooldown("codex", a.id, a);
    expect(manager.getAccount("codex", a.id)).toEqual(newer);
    await manager.resetCooldown("codex", a.id, newer);
    expect(manager.getAccount("codex", a.id)).toMatchObject({ status: "ready", cooldownUntil: null });
  } finally {
    await manager.dispose();
  }
});
