import { DurableObject } from "cloudflare:workers";
import { counters, serve } from "./catalog.js";

import { authorizeReview } from "./quota.js";

const quotaPath = "/api/marketplace/review-slot";
const url = "https://raw.githubusercontent.com/gomsoon-org/gomsoon/main/marketplace/catalog.json";

export class MarketStats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = counters((query, ...args) => ctx.storage.sql.exec(query, ...args).toArray());
  }

  async fetch(request) {
    if (new URL(request.url).pathname === quotaPath) {
      return authorizeReview(request, this.env.MARKET_QUOTA_KEY, this.ctx.storage.sql);
    }
    if (!this.catalog || Date.now() >= this.expires) {
      this.catalog = fetch(url, { signal: AbortSignal.timeout(5000), redirect: "manual" }).then((response) => {
        if (!response.ok) throw new Error("Catalog unavailable");
        return response.json();
      });
      this.expires = Date.now() + 60000;
    }
    try {
      return await serve(request, await this.catalog, this.store);
    } catch {
      this.expires = 0;
      return new Response("Catalog unavailable", { status: 503 });
    }
  }
}

export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path !== quotaPath && path !== "/api/marketplace") return env.ASSETS.fetch(request);
    const id = env.MARKET_STATS.idFromName("catalog");
    return env.MARKET_STATS.get(id).fetch(request);
  },
};
