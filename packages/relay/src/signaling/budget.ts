/**
 * The two bounds of the signaling server: how many connections are open at once,
 * and how many setup requests arrive within a minute. Neither counts projects or
 * shared workspaces, which the server never registers.
 */
export interface Limits {
  connections: number;
  perMinute: number;
}

/** Whether one more request fits, given what is open now and what arrived in the last minute. */
export function admit(open: number, recent: number, limits: Limits): boolean {
  return open < limits.connections && recent < limits.perMinute;
}

const WINDOW_MS = 60_000;

/** When the admitted requests of the last minute arrived. Holds at most `perMinute` of them. */
export class RequestWindow {
  private readonly times: number[] = [];

  add(now: number): void {
    this.times.push(now);
  }

  count(now: number): number {
    while (this.times.length > 0 && now - this.times[0]! >= WINDOW_MS) this.times.shift();
    return this.times.length;
  }

  /** Until the oldest request leaves the window and makes room. */
  retryAfterMs(now: number): number {
    return this.count(now) === 0 ? 0 : Math.ceil(this.times[0]! + WINDOW_MS - now);
  }
}

export function checkLimits(limits: Limits): void {
  for (const value of [limits.connections, limits.perMinute]) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("Signaling limits must be positive integers");
    }
  }
}

/** No default limit is decided yet, so both must be written out for a test run. */
export function readLimits(env: Record<string, string | undefined>): Limits {
  const read = (name: string): number => {
    const value = Number(env[name] || Number.NaN);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
    return value;
  };
  return {
    connections: read("GOMSOON_SIGNALING_TEST_CONNECTIONS"),
    perMinute: read("GOMSOON_SIGNALING_TEST_PER_MINUTE"),
  };
}
