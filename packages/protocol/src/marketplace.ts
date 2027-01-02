import { z } from "zod";

export const MARKET_URL = "https://gomsoon.com/api/marketplace";
const issue = "https://github.com/gomsoon-org/gomsoon/issues/new?template=plugin-";
export const MARKET_SUBMIT = issue + "submit.yml";
export const MARKET_REPORT = issue + "report.yml";

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const count = z.number().int().safe().nonnegative();
const relativePath = (path: string) =>
  path
    .split("/")
    .every((part) => /^[a-zA-Z0-9_.-]+$/.test(part) && ![".", "..", ".git"].includes(part.toLowerCase()));
export const MarketEntrySchema = z
  .object({
    id: id.refine((value) => value !== "marketplace"),
    commit,
    name: z.string().min(1).max(128),
    author: z.string().min(1).max(64),
    repository: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/)
      .refine((value) => relativePath(value)),
    path: z
      .string()
      .max(512)
      .refine((p) => !p || relativePath(p)),
    version: z.string().min(1).max(128),
    category: z.string().min(1).max(64),
    description: z.string().max(512),
    overview: z.string().max(12000),
    permissions: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
    cover: z.string().max(2048).optional(),
    screenshots: z.array(z.string().max(2048)).max(10),
    build: z.array(z.array(z.string().max(2048)).min(1).max(64)).max(32),
    publishedAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    counts: z.object({ week: count, previousWeek: count, month: count, all: count }),
  })
  .refine((e) => {
    const prefix =
      "https://raw.githubusercontent.com/" +
      e.repository +
      "/" +
      e.commit +
      "/" +
      (e.path ? e.path + "/" : "");
    return (
      e.author.toLowerCase() === e.repository.split("/")[0].toLowerCase() &&
      [...e.screenshots, ...(e.cover === undefined ? [] : [e.cover])].every(
        (url) => url.startsWith(prefix) && relativePath(url.slice(prefix.length))
      )
    );
  }, "Publisher and images must match the pinned source");
export type MarketEntry = z.infer<typeof MarketEntrySchema>;
export const MarketCatalogSchema = z
  .object({
    entries: z.array(MarketEntrySchema),
    blocked: z.array(z.object({ id, commit, reason: z.string().min(1).max(1024) })),
  })
  .refine((c) => new Set(c.entries.map((e) => e.id)).size === c.entries.length, "Duplicate plugin id");
export type MarketCatalog = z.infer<typeof MarketCatalogSchema>;

export function marketSearch(entries: MarketEntry[], query: string): MarketEntry[] {
  const phrase = query.trim().toLowerCase();
  if (!phrase) return entries.slice();
  const words = phrase.split(/\s+/);
  return entries
    .flatMap((entry) => {
      const fields = [entry.name, entry.id, entry.author, entry.category, entry.description].map((s) =>
        s.toLowerCase()
      );
      const hits = words.map((word) => fields.findIndex((s) => s.includes(word)));
      if (hits.includes(-1)) return [];
      const rank = fields[0] === phrase ? -2 : fields[1] === phrase ? -1 : Math.max(...hits);
      return [{ entry, rank }];
    })
    .sort((a, b) => a.rank - b.rank)
    .map((hit) => hit.entry);
}

export function popularPlugins(
  entries: MarketEntry[],
  period: "week" | "month" | "all" = "week"
): MarketEntry[] {
  return entries
    .slice()
    .sort((a, b) => b.counts[period] - a.counts[period] || a.id.localeCompare(b.id, "en"));
}

function rotate<T>(items: T[], day: number) {
  const offset = day % (items.length || 1);
  return items.slice(offset).concat(items.slice(0, offset));
}

/** The same UTC day and catalog produce the same shelves on all clients. */
export function marketPicks(entries: MarketEntry[], day = Math.floor(Date.now() / 86400000)): MarketEntry[] {
  const popular = popularPlugins(entries).filter((e) => e.counts.week > 0);
  const picks = new Map<string, MarketEntry>();
  const add = (entry?: MarketEntry) => {
    if (entry && picks.size < 8) picks.set(entry.id, entry);
  };
  const growth = (e: MarketEntry) => e.counts.week - e.counts.previousWeek;
  for (let start = 0; start < 12; start += 3) add(rotate(popular.slice(start, start + 3), day)[0]);
  const leaders = [...picks.values()];
  const rising = popular
    .filter((e) => !picks.has(e.id) && growth(e) > 0)
    .sort((a, b) => growth(b) - growth(a))
    .slice(0, 2);
  const groups = new Map<string, MarketEntry[]>();
  for (const e of popular) {
    if (picks.has(e.id) || rising.includes(e)) continue;
    const group = groups.get(e.category) ?? [];
    group.push(e);
    groups.set(e.category, group);
  }
  for (const group of rotate([...groups.values()], day).slice(0, 2)) add(rotate(group, day)[0]);
  const categories = [...picks.values()].slice(leaders.length);
  picks.clear();
  // Both rows, including the collapsed four-card preview, reflect the mix.
  for (const i of [0, 1]) {
    add(leaders[2 * i]);
    add(leaders[2 * i + 1]);
    add(categories[i]);
    add(rising[i]);
  }
  rotate(popular, day).forEach(add);
  rotate(
    entries.slice().sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)),
    day * 4
  ).forEach(add);
  return [...picks.values()];
}
