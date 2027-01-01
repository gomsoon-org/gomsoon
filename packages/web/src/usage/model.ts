import type { UsageAccount, UsageWindow } from "@gomsoon/protocol";
import { z } from "zod";

const prefsSchema = z.object({
  used: z.boolean(),
  order: z.array(z.string()),
  pins: z.array(z.string()).nullable(),
});
export type Preferences = z.infer<typeof prefsSchema>;
export function preferences(key: string): Preferences {
  try {
    return prefsSchema.parse(JSON.parse(localStorage.getItem(key) ?? "null"));
  } catch {
    return { used: false, order: [], pins: null };
  }
}

export function fitCount(
  availableWidth: number,
  itemWidths: number[],
  gap: number,
  overflowWidth: (hidden: number) => number,
): number {
  const total = itemWidths.length;
  if (total === 0) return 0;
  if (availableWidth <= 0 || itemWidths.every((w) => w <= 0)) return total;
  let sum = 0;
  for (let i = 0; i < total; i++) sum += itemWidths[i];
  if (sum + gap * (total - 1) <= availableWidth + 0.01) return total;
  for (let count = total - 1; count >= 1; count--) {
    sum -= itemWidths[count];
    if (sum + gap * count + overflowWidth(total - count) <= availableWidth + 0.01) return count;
  }
  return 1;
}

export const accountKey = (a: UsageAccount) => JSON.stringify([a.provider, a.accountId]);
export const itemKey = (a: UsageAccount, w: UsageWindow) => JSON.stringify([a.provider, a.accountId, w.id]);
export const period = (w: UsageWindow) => String(w.periodMinutes ?? w.label);
export const amount = (remaining: number, used: boolean) => Math.round(used ? 100 - remaining : remaining);
export const color = (remaining: number) =>
  remaining <= 10 ? "#ff9189" : remaining <= 20 ? "#ffc375" : "#8bc5ff";
export const shortLabel = (w: UsageWindow) =>
  w.periodMinutes === 10080 ? "7d" : w.periodMinutes === 300 ? "5h" : w.label;

export function ordered(accounts: UsageAccount[], order: string[]) {
  const rank = (a: UsageAccount) => {
    const i = order.indexOf(accountKey(a));
    return i < 0 ? Infinity : i;
  };
  return [...accounts].sort((a, b) => rank(a) - rank(b));
}

export function limiting(a: UsageAccount) {
  return a.windows.reduce<UsageWindow | undefined>(
    (best, w) => (!best || w.remaining < best.remaining ? w : best),
    undefined,
  );
}

export function defaultPins(accounts: UsageAccount[]) {
  return accounts
    .flatMap((a) => {
      const w = limiting(a);
      return w ? [itemKey(a, w)] : [];
    })
    .slice(0, 3);
}

export function duration(ms: number) {
  const minutes = Math.ceil(ms / 60000);
  if (minutes <= 0) return "now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440)
    return Math.floor(minutes / 60) + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
  return Math.floor(minutes / 1440) + "d " + Math.floor((minutes % 1440) / 60) + "h";
}

/** A reset or a long outage breaks the consumption curve. */
export function segments(w: UsageWindow) {
  const points = [
    ...w.history.filter((p) => p.at < w.observedAt),
    { at: w.observedAt, remaining: w.remaining, resetsAt: w.resetsAt },
  ].sort((a, b) => a.at - b.at);
  const parts: (typeof points)[] = [];
  for (const p of points) {
    const prev = parts.at(-1)?.at(-1);
    if (!prev || p.resetsAt !== prev.resetsAt || p.at - prev.at > 86_400_000 || p.remaining > prev.remaining)
      parts.push([]);
    parts.at(-1)!.push(p);
  }
  return parts;
}

export function menuReading(
  accounts: UsageAccount[],
  provider: UsageAccount["provider"],
  accountId?: string | null,
  model?: string,
) {
  const list = accounts.filter((a) => a.provider === provider);
  const a =
    accountId != null
      ? list.find((a) => a.accountId === accountId)
      : (list.find((a) => a.status === "ready") ?? list[0]);
  if (!a) return undefined;
  let windows = a.windows;
  if (provider === "antigravity" && model) {
    const group = /^(3p|claude|gpt|anthropic|openai)-/i.test(model)
      ? "3p-"
      : /^gemini-/i.test(model)
        ? "gemini-"
        : null;
    if (group && windows.some((w) => /^(3p|gemini)-/.test(w.id)))
      windows = windows.filter((w) => w.id.startsWith(group));
  }
  return { a, w: limiting({ ...a, windows }) };
}
