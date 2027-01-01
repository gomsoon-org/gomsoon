import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  UsageStoreSchema,
  type ProviderAccount,
  type ProviderId,
  type UsageAccount,
  type UsagePoint,
  type UsageSnapshot,
  type UsageWindow,
} from "@gomsoon/protocol";
import { writeTextAtomicDurable } from "../accounts/isolation.js";
import { UsageProbeAuthError } from "./probe.js";
import { claudeLimits, codexLimits, type Reading } from "./readings.js";

const minute = 60_000;
const retention = 90 * 1440 * minute;
const key = (a: ProviderAccount) =>
  createHash("sha256")
    .update(JSON.stringify([a.provider, a.id, a.createdAt, a.accountHint]))
    .digest("hex");

type Load = (account: ProviderAccount, signal: AbortSignal) => Promise<Reading[]>;
type StatusChange = (
  account: ProviderAccount,
  next: { status: "ready" | "reauth_required"; error: string | null },
) => void | Promise<void>;

export function forecast(points: UsagePoint[]): number | null {
  const last = points.at(-1);
  if (!last?.resetsAt || !last.remaining || last.resetsAt <= last.at) return null;
  let first = last;
  for (let i = points.length - 2; i >= 0; i--) {
    const p = points[i]!;
    if (p.resetsAt !== last.resetsAt || p.remaining < first.remaining || first.at - p.at > 60 * minute) break;
    first = p;
  }
  const elapsed = last.at - first.at;
  const spent = first.remaining - last.remaining;
  if (elapsed < 5 * minute || spent <= 0) return null;
  const at = last.at + Math.ceil((last.remaining * elapsed) / spent);
  return at < last.resetsAt ? at : null;
}

// Keep the last sample of each bucket. A reset always starts a new segment.
function compact(points: UsagePoint[], now: number, transport = false): UsagePoint[] {
  const out: UsagePoint[] = [];
  for (const p of points) {
    if (p.at < now - retention) continue;
    const age = now - p.at;
    const width =
      (age < 6 * 60 * minute
        ? transport
          ? 10
          : 5
        : age < 7 * 1440 * minute
          ? transport
            ? 120
            : 30
          : 1440) * minute;
    const prev = out.at(-1);
    if (prev && prev.resetsAt === p.resetsAt && Math.floor(prev.at / width) === Math.floor(p.at / width))
      out.pop();
    out.push(p);
  }
  return out;
}

function sanitizeUsageError(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : null;
}

export class UsageService {
  private windows = new Map<string, UsageWindow[]>();
  private attempts = new Map<string, number>();
  private failed = new Set<string>();
  private pending = new Map<string, Promise<void>>();
  private writes = Promise.resolve();
  private stop = new AbortController();
  private file: string;

  constructor(
    home: string,
    private accounts: () => ProviderAccount[],
    private load: Load,
    private onStatusChange?: StatusChange,
  ) {
    this.file = join(home, "usage.json");
  }

  async restore() {
    try {
      const data = UsageStoreSchema.parse(JSON.parse(await readFile(this.file, "utf8")));
      for (const a of this.accounts()) {
        const rows = data[key(a)]?.filter((w) => w.observedAt > Date.now() - retention);
        if (rows?.length) this.windows.set(key(a), rows);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("Ignoring unreadable usage history");
    }
  }

  private save() {
    this.writes = this.writes
      .then(async () => {
        const active = new Set(this.accounts().map(key));
        const data = Object.fromEntries([...this.windows].filter(([id]) => active.has(id)));
        await writeTextAtomicDurable(this.file, JSON.stringify(data));
      })
      .catch(() => console.warn("Could not persist usage history"));
  }

  private record(id: string, readings: Reading[], partial: boolean, now: number) {
    if (!readings.length || this.stop.signal.aborted) return;
    const prior = new Map(this.windows.get(id)?.map((w) => [w.id, w]));
    const next = partial ? new Map(prior) : new Map<string, UsageWindow>();
    for (const reading of readings) {
      const previous = prior.get(reading.id);
      if (previous && previous.observedAt > now) {
        next.set(previous.id, previous);
        continue;
      }
      const { remaining, resetsAt } = reading;
      const history = compact([...(previous?.history ?? []), { at: now, remaining, resetsAt }], now);
      next.set(reading.id, { ...reading, observedAt: now, history, runsOutAt: forecast(history) });
    }
    this.windows.set(id, [...next.values()]);
    this.failed.delete(id);
    this.save();
  }

  observe(provider: "claude" | "codex", accountId: string | undefined, raw: unknown) {
    const a = this.accounts().find((a) => a.provider === provider && a.id === accountId && a.enabled);
    if (!a) return;
    this.record(key(a), provider === "claude" ? claudeLimits(raw) : codexLimits(raw), true, Date.now());
  }

  private refresh(a: ProviderAccount, manual: boolean) {
    const id = key(a);
    const inFlight = this.pending.get(id);
    if (inFlight) return inFlight;
    const now = Date.now();
    const interval = this.failed.has(id) ? minute : a.provider === "codex" ? 5 * minute : 15 * minute;
    const expired = this.windows.get(id)?.some((w) => w.resetsAt && w.resetsAt <= now);
    if (now - (this.attempts.get(id) ?? 0) < (manual ? 15_000 : expired ? minute : interval)) return;
    this.attempts.set(id, now);
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(15_000)]);
    const work = this.load(a, signal)
      .then(async (rows) => {
        if (!rows.length || signal.aborted) {
          this.failed.add(id);
          return;
        }
        const superseded = this.windows.get(id)?.some((w) => w.observedAt > now);
        this.record(id, rows, false, now);
        // Only a full poll can replace a Codex wait. Turn events can contain just one pool.
        const until = Date.parse(a.cooldownUntil ?? "");
        const recovered =
          a.provider === "codex" &&
          a.status === "cooldown" &&
          until > now &&
          // A still-active week can end after an unrelated short cooldown.
          rows.some((w) =>
            w.id === "codex:10080" &&
            w.resetsAt !== null &&
            w.resetsAt > until &&
            w.resetsAt - 10080 * minute >= Date.parse(a.updatedAt)
          ) &&
          rows.every((w) => w.remaining > 0 && w.resetsAt !== null && w.resetsAt > Date.now()) &&
          !superseded;
        if (a.status === "reauth_required" || recovered) {
          try {
            await this.onStatusChange?.(a, { status: "ready", error: null });
          } catch {
            console.warn("Could not sync recovered account status after usage probe");
          }
        }
      })
      .catch(async (error) => {
        this.failed.add(id);
        if (error instanceof UsageProbeAuthError && !signal.aborted) {
          try {
            await this.onStatusChange?.(a, { status: "reauth_required", error: error.message });
          } catch {
            console.warn("Could not sync reauth_required account status after usage probe");
          }
        }
      })
      .finally(() => {
        this.pending.delete(id);
      });
    this.pending.set(id, work);
    return work;
  }

  async snapshot(
    refresh: boolean | { provider: string; accountId: string } = false,
    anonymous = false,
    summary = false,
  ): Promise<UsageSnapshot> {
    const manual = refresh !== false;
    const publicId = (a: ProviderAccount) => anonymous ? key(a).slice(0, 16) : a.id;
    const enabled = (a: ProviderAccount) => a.enabled && (a.status === "ready" || a.status === "cooldown");
    const probeable = (a: ProviderAccount) =>
      enabled(a) || (manual && a.enabled && a.status === "reauth_required" && a.provider === "antigravity");
    const jobs = this.accounts()
      .filter(probeable)
      .filter((a) => typeof refresh === "boolean" ||
        (a.provider === refresh.provider && publicId(a) === refresh.accountId))
      .map((a) => this.refresh(a, manual));
    await Promise.all(jobs);
    const now = Date.now();
    const accounts = this.accounts().map((a, i): UsageAccount => {
      const id = key(a);
      if (a.enabled && a.status === "reauth_required") {
        return {
          provider: a.provider,
          accountId: publicId(a),
          label: anonymous ? "Account " + (i + 1) : a.label,
          status: "reauth_required",
          ...(anonymous ? {} : { error: sanitizeUsageError(a.lastError) }),
          windows: [],
        };
      }
      const rows = enabled(a) ? (this.windows.get(id) ?? []) : [];
      const stale =
        this.failed.has(id) ||
        rows.some((w) => now - w.observedAt > 20 * minute || (w.resetsAt !== null && w.resetsAt <= now));
      return {
        provider: a.provider,
        accountId: publicId(a),
        label: anonymous ? "Account " + (i + 1) : a.label,
        status: !enabled(a) ? "disconnected" : !rows.length ? "unavailable" : stale ? "stale" : "ready",
        windows: rows.map((w) => ({
          ...w,
          history: summary ? [] : compact(w.history, now, true),
          runsOutAt: stale || (w.runsOutAt ?? 0) <= now ? null : w.runsOutAt,
        })),
      };
    });
    return { observedAt: now, accounts };
  }

  /**
   * Returns cached usage windows keyed by accountId for a provider, and kicks off a throttled
   * background refresh when stale so routing stays synchronous without blocking turns.
   */
  readWindowsForRouting(provider: ProviderId): Map<string, readonly UsageWindow[]> {
    const out = new Map<string, readonly UsageWindow[]>();
    for (const a of this.accounts()) {
      if (a.provider !== provider || !a.enabled) continue;
      const rows = this.windows.get(key(a));
      if (rows?.length) out.set(a.id, rows);
      if (!this.stop.signal.aborted && (a.status === "ready" || a.status === "cooldown")) {
        void this.refresh(a, false);
      }
    }
    return out;
  }

  async close() {
    this.stop.abort();
    await Promise.allSettled(this.pending.values());
    await this.writes;
  }
}
