import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isIPv6 } from "node:net";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";

/** Sustained rates and the burst allowed above them. */
export interface RateLimit {
  bytesPerSecond: number;
  burstBytes: number;
  messagesPerSecond: number;
  burstMessages: number;
}

export interface RelayLimits {
  connectionsPerAddress: number;
  /** Connections from one IPv6 /48, which one customer can hold many /64s of. */
  connectionsPerNetwork: number;
  routesPerAddress: number;
  connectAttemptsPerSecond: number;
  connectAttemptBurst: number;
  /** Notifications for phones. */
  pushesPerSecond: number;
  pushBurst: number;
  /** The same for a whole IPv6 /48, whose addresses are free to take. */
  networkPushesPerSecond: number;
  networkPushBurst: number;
  /** Push requests of one network handled at once. */
  pushesPerNetwork: number;
  /** Transfer one address may send in a UTC day, so that it cannot use up everyone's month. */
  dailyBytesPerAddress: number;
  /** One socket. Lower than the route and address rates, so one client cannot use them up. */
  socket: RateLimit;
  route: RateLimit;
  address: RateLimit;
}

const MIB = 1024 * 1024;

export const DEFAULT_LIMITS: RelayLimits = {
  connectionsPerAddress: 64,
  connectionsPerNetwork: 128,
  // Offices and mobile carriers put many Macs behind one address.
  routesPerAddress: 16,
  connectAttemptsPerSecond: 1,
  connectAttemptBurst: 60,
  pushesPerSecond: 1,
  pushBurst: 60,
  networkPushesPerSecond: 2,
  networkPushBurst: 120,
  pushesPerNetwork: 8,
  dailyBytesPerAddress: 5_000_000_000,
  // Terminal output and chat deltas are many small frames, so the message rates are far above what
  // one daemon sends. The bursts also cover attachments sent in chunks.
  socket: {
    bytesPerSecond: 2 * MIB,
    burstBytes: 32 * MIB,
    messagesPerSecond: 2000,
    burstMessages: 10_000,
  },
  route: {
    bytesPerSecond: 8 * MIB,
    burstBytes: 64 * MIB,
    messagesPerSecond: 6000,
    burstMessages: 30_000,
  },
  address: {
    bytesPerSecond: 12 * MIB,
    burstBytes: 96 * MIB,
    messagesPerSecond: 10_000,
    burstMessages: 50_000,
  },
};

export class TokenBucket {
  private tokens: number;
  private refilledAt = performance.now();

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
  ) {
    this.tokens = burst;
  }

  private refill(): void {
    const now = performance.now();
    this.tokens = Math.min(
      this.burst,
      this.tokens + ((now - this.refilledAt) / 1000) * this.perSecond,
    );
    this.refilledAt = now;
  }

  /** Milliseconds until the debt is repaid; 0 when there is none. */
  waitMs(): number {
    this.refill();
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / this.perSecond) * 1000);
  }

  /** Takes `amount` even when that leaves a debt. */
  take(amount: number): void {
    this.refill();
    this.tokens -= amount;
  }

  /** Takes `amount` only when it is available. */
  tryTake(amount: number): boolean {
    this.refill();
    if (this.tokens < amount) return false;
    this.tokens -= amount;
    return true;
  }

  isFull(): boolean {
    this.refill();
    return this.tokens >= this.burst;
  }
}

export class Throttle {
  private readonly bytes: TokenBucket;
  private readonly messages: TokenBucket;

  constructor(limit: RateLimit) {
    this.bytes = new TokenBucket(limit.bytesPerSecond, limit.burstBytes);
    this.messages = new TokenBucket(limit.messagesPerSecond, limit.burstMessages);
  }

  waitMs(): number {
    return Math.max(this.bytes.waitMs(), this.messages.waitMs());
  }

  take(bytes: number): void {
    this.bytes.take(bytes);
    this.messages.take(1);
  }

  isIdle(): boolean {
    return this.bytes.isFull() && this.messages.isFull();
  }
}

/** IPv4 addresses count one by one; IPv6 by /64, since one host gets a whole /64. */
export function addressKey(address: string): string {
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  if (!isIPv6(plain)) return plain;
  const [head = "", tail] = plain.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

/** Transfer quotas count IPv6 by /48, which one user can easily hold, rather than by /64. */
export function quotaKey(address: string): string {
  if (!address.endsWith("::/64")) return address;
  return `${address.slice(0, -"::/64".length).split(":").slice(0, 3).join(":")}::/48`;
}

export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    // The proxy appends the address it saw, so only the last entry cannot be made up by the peer.
    const forwarded = req.headers["x-forwarded-for"];
    const last = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded)
      ?.split(",")
      .at(-1)
      ?.trim();
    if (last) return addressKey(last);
  }
  return addressKey(req.socket.remoteAddress ?? "unknown");
}

/** One address may use only this share of the whole relay's day, so it cannot end the day alone. */
const ADDRESS_DAY_SHARE = 0.1;
const MIN_ADDRESS_DAY_BYTES = 100_000_000;

/** What one address may send today: its own limit, and at most a tenth of the relay's day. */
export function addressDayLimit(perAddress: number, dayShare: number): number {
  return Math.min(perAddress, Math.max(MIN_ADDRESS_DAY_BYTES, dayShare * ADDRESS_DAY_SHARE));
}

/** Bytes sent for each key in the current UTC day. */
export class DailyQuota {
  private day = new Date().toISOString().slice(0, 10);
  private readonly used = new Map<string, number>();

  private roll(): void {
    const day = new Date().toISOString().slice(0, 10);
    if (day === this.day) return;
    this.day = day;
    this.used.clear();
  }

  /** Counts `bytes` if they fit in what is left of the day. */
  spend(key: string, bytes: number, limit: number): boolean {
    this.roll();
    const total = (this.used.get(key) ?? 0) + bytes;
    this.used.set(key, Math.min(total, limit));
    return total <= limit;
  }

  isSpent(key: string, limit: number): boolean {
    this.roll();
    return (this.used.get(key) ?? 0) >= limit;
  }
}

/** A day may use this many days' even share of what is left of the month. */
const DAY_SHARE_DAYS = 5;
const MIN_DAY_SHARE = 1_000_000_000;
const RESERVED_SHARE_OF_EVEN_DAY = 0.5;

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Bytes forwarded in the current UTC month, kept on disk so a restart does not reset the budget. A
 * single day can use only part of what is left, so that one busy day does not end the month.
 */
export class TransferBudget {
  /** The count on disk could not be read, so the month is treated as spent. */
  readonly damaged: boolean = false;
  private day = utcDay();
  private used = 0;
  private dayUsed = 0;
  private dayShare = 0;
  private changed = false;

  constructor(
    private readonly limit: number,
    private readonly file?: string,
  ) {
    if (file) {
      try {
        const stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const { month, bytes, day, dayBytes } = stored;
        if (typeof month !== "string" || !(typeof bytes === "number" && bytes >= 0)) {
          throw new Error("Invalid usage file");
        }
        if (month === this.day.slice(0, 7)) {
          this.used = bytes;
          if (day === this.day && typeof dayBytes === "number") this.dayUsed = dayBytes;
        }
      } catch (error) {
        // A missing file is a new month's zero. A damaged one must not lift the limit.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.used = limit;
          this.changed = true;
          this.damaged = true;
        }
      }
    }
    this.dayShare = this.shareOfRest(this.used - this.dayUsed);
  }

  private shareOfRest(usedBeforeToday: number): number {
    const [year = 0, month = 0, date = 0] = this.day.split("-").map(Number);
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const daysLeft = days - date + 1;
    const rest = Math.max(0, this.limit - usedBeforeToday);
    // Every later day keeps half the month's even share, so a run of busy days cannot end the month.
    const reserve = (daysLeft - 1) * (this.limit / days) * RESERVED_SHARE_OF_EVEN_DAY;
    const share = Math.min(rest * Math.min(1, DAY_SHARE_DAYS / daysLeft), rest - reserve);
    return Math.ceil(Math.max(Math.min(MIN_DAY_SHARE, rest), share));
  }

  /** What the whole relay may forward today. */
  dayShareBytes(): number {
    this.roll();
    return this.dayShare;
  }

  private roll(): void {
    const day = utcDay();
    if (day === this.day) return;
    if (day.slice(0, 7) !== this.day.slice(0, 7)) this.used = 0;
    this.day = day;
    this.dayUsed = 0;
    this.dayShare = this.shareOfRest(this.used);
    this.changed = true;
  }

  /** Counts `bytes` if they fit in what is left of the month and of the day. */
  spend(bytes: number): boolean {
    this.roll();
    if (this.used + bytes > this.limit) {
      this.used = this.limit;
      this.changed = true;
      return false;
    }
    if (this.dayUsed + bytes > this.dayShare) {
      this.dayUsed = this.dayShare;
      this.changed = true;
      return false;
    }
    this.used += bytes;
    this.dayUsed += bytes;
    this.changed = true;
    return true;
  }

  isMonthSpent(): boolean {
    this.roll();
    return this.used >= this.limit;
  }

  /** Whether nothing more is forwarded for now, because of the month's limit or today's share. */
  isSpent(): boolean {
    return this.isMonthSpent() || this.dayUsed >= this.dayShare;
  }

  usedBytes(): number {
    this.roll();
    return this.used;
  }

  save(): void {
    if (!this.file || !this.changed) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    const month = this.day.slice(0, 7);
    writeFileSync(
      temporary,
      JSON.stringify({ month, bytes: this.used, day: this.day, dayBytes: this.dayUsed }),
    );
    renameSync(temporary, this.file);
    this.changed = false;
  }
}
