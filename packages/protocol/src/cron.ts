/**
 * Five field cron expressions read in an IANA time zone.
 *
 * Daylight saving follows cron(8): a time the clock skips still runs, once, right after the
 * change, and a time that comes twice runs only the first time. When the minute or hour field
 * starts with `*`, the expression follows real time instead.
 */

export interface CronExpression {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayIsStar: boolean;
  weekdayIsStar: boolean;
  timeIsWildcard: boolean;
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The longest wait between two real dates is a leap day over a skipped leap year. */
const SEARCH_DAYS = 366 * 9;

export function parseCron(expression: string): CronExpression {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error("A cron expression has five fields: minute hour day month weekday");
  }
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const weekdays = parseField(weekday, 0, 7, "weekday").map((value) => value % 7);
  return {
    minutes: parseField(minute, 0, 59, "minute"),
    hours: parseField(hour, 0, 23, "hour"),
    days: new Set(parseField(day, 1, 31, "day")),
    months: new Set(parseField(month, 1, 12, "month")),
    weekdays: new Set(weekdays),
    dayIsStar: day.startsWith("*"),
    weekdayIsStar: weekday.startsWith("*"),
    timeIsWildcard: minute.startsWith("*") || hour.startsWith("*"),
  };
}

function parseField(field: string, min: number, max: number, label: string): number[] {
  const values = new Set<number>();
  for (const item of field.split(",")) {
    const match = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(item);
    const fail = () => new Error(`Invalid cron ${label}: ${field}`);
    if (!match) throw fail();
    const [, star, first, last, step] = match;
    // A step needs something to step through.
    if (step !== undefined && !star && last === undefined) throw fail();
    const from = star ? min : Number(first);
    const to = star ? max : Number(last ?? first);
    const by = step === undefined ? 1 : Number(step);
    if (from < min || to > max || from > to || by < 1) throw fail();
    for (let value = from; value <= to; value += by) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    try {
      found = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      throw new Error(`Unknown time zone: ${timeZone}`);
    }
    formatters.set(timeZone, found);
  }
  return found;
}

export function validateTimeZone(timeZone: string): void {
  formatter(timeZone);
}

/** The wall clock in a zone at an instant, written as if it were UTC. */
function wallTime(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(instant)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
}

function offsetAt(instant: number, timeZone: string): number {
  const whole = Math.floor(instant / 1000) * 1000;
  return wallTime(whole, timeZone) - whole;
}

export function localDate(instant: Date, timeZone: string): string {
  return new Date(wallTime(instant.getTime(), timeZone)).toISOString().slice(0, 10);
}

function matchesDate(cron: CronExpression, date: Date): boolean {
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;
  const day = cron.days.has(date.getUTCDate());
  const weekday = cron.weekdays.has(date.getUTCDay());
  return cron.dayIsStar || cron.weekdayIsStar ? day && weekday : day || weekday;
}

/** Every instant the expression fires on one local date, in order. */
function instantsOn(cron: CronExpression, midnight: number, timeZone: string): number[] {
  const before = offsetAt(midnight - DAY_MS, timeZone);
  const after = offsetAt(midnight + 2 * DAY_MS, timeZone);
  const instants: number[] = [];
  for (const hour of cron.hours) {
    for (const minute of cron.minutes) {
      const wall = midnight + (hour * 60 + minute) * MINUTE_MS;
      if (before === after) {
        instants.push(wall - before);
        continue;
      }
      // The offset changes near this date: ask which of the two offsets gives this wall time.
      const real = [wall - before, wall - after]
        .filter((instant) => wallTime(instant, timeZone) === wall)
        .sort((a, b) => a - b);
      if (cron.timeIsWildcard) instants.push(...real);
      else instants.push(real[0] ?? changeBetween(wall - after, wall - before, timeZone));
    }
  }
  return [...new Set(instants)].sort((a, b) => a - b);
}

/** The first minute in the range that uses the later offset: where skipped times run. */
function changeBetween(from: number, to: number, timeZone: string): number {
  const later = offsetAt(to, timeZone);
  let low = from;
  let high = to;
  while (high - low > MINUTE_MS) {
    const middle = low + Math.floor((high - low) / (2 * MINUTE_MS)) * MINUTE_MS;
    if (offsetAt(middle, timeZone) === later) high = middle;
    else low = middle;
  }
  return high;
}

/** The first run strictly after `after`, or null if the date never comes. */
export function nextRunAfter(cron: CronExpression, timeZone: string, after: Date): Date | null {
  const start = Date.parse(`${localDate(after, timeZone)}T00:00:00Z`) - DAY_MS;
  for (let day = 0; day < SEARCH_DAYS; day += 1) {
    const midnight = start + day * DAY_MS;
    if (!matchesDate(cron, new Date(midnight))) continue;
    const next = instantsOn(cron, midnight, timeZone).find((instant) => instant > after.getTime());
    if (next !== undefined) return new Date(next);
  }
  return null;
}

const MAX_DURATION_MS = 365 * DAY_MS;
const UNIT_MS: Record<string, number> = {
  d: DAY_MS,
  h: 3_600_000,
  m: MINUTE_MS,
  s: 1_000,
};

/** Parses relative durations such as `30m`, `2h`, `1h30m`, or `2d` into milliseconds. */
export function parseDurationMs(input: string): number {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Use a duration like 30m, 2h, or 1h30m");
  const seen = new Set<string>();
  let total = 0;
  let index = 0;
  const part = /(\d+)\s*([dhms])/gi;
  while (index < trimmed.length) {
    while (index < trimmed.length && /\s/.test(trimmed[index]!)) index += 1;
    if (index >= trimmed.length) break;
    part.lastIndex = index;
    const match = part.exec(trimmed);
    if (!match || match.index !== index) {
      throw new Error("Use a duration like 30m, 2h, or 1h30m");
    }
    const amount = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    if (seen.has(unit)) {
      throw new Error(`Duplicate duration unit "${unit}". Use a duration like 1h30m`);
    }
    seen.add(unit);
    total += amount * UNIT_MS[unit]!;
    index = part.lastIndex;
  }
  if (total <= 0) throw new Error("Duration must be greater than zero");
  if (total > MAX_DURATION_MS) throw new Error("Duration must be 365 days or less");
  return total;
}

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;

function assertValidCalendarDate(year: number, month: number, day: number): void {
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(
      `That date does not exist: ${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    );
  }
}

/**
 * Resolves a one-shot `at` timestamp to an instant.
 * Accepts ISO timestamps with an explicit offset (`Z` or `±HH:MM`) or a local wall-clock
 * timestamp (`YYYY-MM-DDTHH:mm[:ss]`) read in `timeZone`.
 */
export function resolveOneShotAt(at: string, timeZone: string): Date {
  validateTimeZone(timeZone);
  const trimmed = at.trim();
  const match = ISO_DATE_TIME.exec(trimmed);
  if (!match) {
    throw new Error("Use an ISO timestamp like 2027-01-05T15:30:00+11:00 or 2027-01-05T15:30");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");
  const ms = Number((match[7] ?? "0").padEnd(3, "0"));
  const zone = match[8];
  assertValidCalendarDate(year, month, day);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error("Time must be between 00:00:00 and 23:59:59");
  }
  if (zone) {
    const normalized = trimmed.replace(" ", "T");
    const parsed = Date.parse(normalized);
    if (Number.isNaN(parsed)) throw new Error("Invalid timestamp");
    return new Date(parsed);
  }
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const midnight = Date.UTC(year, month - 1, day);
  const before = offsetAt(midnight - DAY_MS, timeZone);
  const after = offsetAt(midnight + 2 * DAY_MS, timeZone);
  if (before === after) return new Date(wall - before + ms);
  const candidates = [wall - before, wall - after]
    .filter((instant) => wallTime(instant, timeZone) === wall)
    .sort((a, b) => a - b);
  const resolved = candidates[0] ?? changeBetween(wall - after, wall - before, timeZone);
  return new Date(resolved + ms);
}
