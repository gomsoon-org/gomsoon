import { MarketCatalogSchema } from "@gomsoon/protocol/marketplace";

const empty = { all: 0, month: 0, week: 0, previousWeek: 0 };

// All operations for one request are synchronous within a single SQLite Durable Object.
export function counters(exec) {
  exec("CREATE TABLE IF NOT EXISTS daily (id TEXT, day INTEGER, n INTEGER NOT NULL, PRIMARY KEY(id,day))");
  exec("CREATE TABLE IF NOT EXISTS recent (token TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
  exec("CREATE INDEX IF NOT EXISTS expiry ON recent(expires)");
  return {
    record(id, token, now) {
      exec("DELETE FROM recent WHERE expires <= ?", now);
      if (!exec("INSERT OR IGNORE INTO recent VALUES (?,?) RETURNING token", token, now + 3600).length)
        return;
      exec(
        `INSERT INTO daily VALUES (?,?,1)
        ON CONFLICT(id,day) DO UPDATE SET n=n+1`,
        id,
        Math.floor(now / 86400)
      );
    },
    snapshot(now) {
      const today = Math.floor(now / 86400);
      const rows = exec(
        `SELECT id, SUM(n) AS total,
        SUM(CASE WHEN day>=? THEN n ELSE 0 END) AS month,
        SUM(CASE WHEN day>=? THEN n ELSE 0 END) AS week,
        SUM(CASE WHEN day BETWEEN ? AND ? THEN n ELSE 0 END) AS previousWeek
        FROM daily GROUP BY id`,
        today - 29,
        today - 6,
        today - 13,
        today - 7
      );
      return new Map(rows.map(({ id, total, ...counts }) => [id, { ...counts, all: total }]));
    },
  };
}

// This random salt lives only for the lifetime of the object instance. Restarts
// can overcount retries. A shared network may undercount distinct installs.
let salt;
export async function serve(request, source, store) {
  const now = Math.floor(Date.now() / 1000);
  const catalog = MarketCatalogSchema.parse({
    entries: source.entries.map((e) => ({ ...e, counts: empty })),
    blocked: source.blocked,
  });
  const denied = new Set(catalog.blocked.map((e) => e.id + ":" + e.commit));
  catalog.entries = catalog.entries.filter((e) => !denied.has(e.id + ":" + e.commit));
  const snapshot = (status = 200) => {
    const stats = store.snapshot(now);
    for (const e of catalog.entries) e.counts = stats.get(e.id) ?? empty;
    return Response.json(catalog, {
      status,
      headers: { "Cache-Control": request.method === "GET" ? "public, max-age=60" : "no-store" },
    });
  };
  if (request.method === "GET") return snapshot();
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const ip = request.headers.get("cf-connecting-ip");
  if (
    !ip ||
    !request.headers.get("content-type")?.startsWith("application/json") ||
    Number(request.headers.get("content-length") ?? 0) > 512
  )
    return new Response(null, { status: 400 });
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (text.length + value.length > 512) {
      void reader.cancel();
      return new Response(null, { status: 413 });
    }
    text += new TextDecoder().decode(value);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!catalog.entries.some((e) => e.id === body?.id && e.commit === body?.commit)) {
    return snapshot(409);
  }
  salt ??= crypto.randomUUID();
  const bytes = new TextEncoder().encode([salt, body.id, ip].join("/"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  store.record(body.id, btoa(String.fromCharCode(...new Uint8Array(digest))), now);
  return snapshot();
}
