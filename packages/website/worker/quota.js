// One SQLite statement claims a slot across all Actions runs. No refunds on
// model errors, retries, or lost responses. Store only reservation times.
const calendar = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit",
});

export function reserve(sql, now) {
  const localDay = calendar.format(new Date(now));
  const month = localDay.slice(0, 7);
  sql.exec("CREATE TABLE IF NOT EXISTS review_slots (at_ms INTEGER, local_day TEXT, local_month TEXT)").toArray();
  const rows = sql.exec(
    `INSERT INTO review_slots (at_ms, local_day, local_month)
     SELECT ?, ?, ?
     WHERE (SELECT COUNT(*) FROM review_slots WHERE at_ms > ?) < 3
       AND (SELECT COUNT(*) FROM review_slots WHERE local_day = ?) < 3
       AND (SELECT COUNT(*) FROM review_slots WHERE local_month = ?) < 99
     RETURNING at_ms`,
    now, localDay, month, now - 86400000, localDay, month,
  ).toArray();
  return rows.length === 1;
}

export function authorizeReview(request, secret, sql) {
  const headers = { "Cache-Control": "no-store" };
  if (request.method !== "POST" || !secret || request.headers.get("Authorization") !== "Bearer " + secret) {
    return new Response(null, { status: 403, headers });
  }
  const granted = reserve(sql, Date.now());
  return Response.json({ granted }, { status: granted ? 200 : 429, headers });
}
