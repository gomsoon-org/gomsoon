import {
  MARKET_REPORT,
  MARKET_URL,
  MarketCatalogSchema,
  marketPicks,
  marketSearch,
  popularPlugins,
  type MarketEntry,
} from "@gomsoon/protocol/marketplace";

const get = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const formatCount = new Intl.NumberFormat("en-US");
const formatDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });
const detailPath = (entry: MarketEntry) => `/plugins/?id=${encodeURIComponent(entry.id)}`;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function image(url: string, alt: string) {
  const img = document.createElement("img");
  img.alt = alt;
  img.loading = "lazy";
  img.referrerPolicy = "no-referrer";
  img.onerror = () => img.remove();
  img.src = url;
  return img;
}

function artwork(entry: MarketEntry, wide = false) {
  // Keep the same monogram and color everywhere, including when a cover fails to load.
  const hue = [...entry.id].reduce((n, letter) => (n * 31 + letter.charCodeAt(0)) % 360, 0);
  const tile = element("span", Array.from(entry.name)[0]?.toUpperCase(), wide ? "cover" : "icon");
  tile.setAttribute("aria-hidden", "true");
  tile.style.setProperty("--hue", String(hue * 137 % 360));
  if (entry.cover) tile.append(image(entry.cover, ""));
  return tile;
}

function listing(entry: MarketEntry, label: string, rank?: number, card = false) {
  const item = element("li");
  const link = element("a", "", card ? "card" : "row");
  link.href = detailPath(entry);
  const copy = element("span", "", "copy");
  copy.append(element("strong", entry.name), element("span", entry.description, "summary"));
  if (rank) link.append(element("span", String(rank), "rank"));
  link.append(artwork(entry, card), copy, element("span", label, "label"), element("span", "View", "view"));
  item.append(link);
  return item;
}

function browse(entries: MarketEntry[]) {
  const query = get<HTMLInputElement>("#query");
  const category = get<HTMLSelectElement>("#category");
  const period = get<HTMLSelectElement>("#period");
  for (const value of [...new Set(entries.map(e => e.category))].sort()) {
    category.add(new Option(value, value));
  }

  function filter() {
    const active = Boolean(query.value.trim() || category.value);
    get("#browse").hidden = active;
    get("#filtered").hidden = !active;
    if (!active) return;
    const matches = marketSearch(entries.filter(e => !category.value || e.category === category.value), query.value);
    get("#results").replaceChildren(...(matches.length
      ? matches.map(entry => listing(entry, entry.category))
      : [element("li", "No plugins match these filters.")]));
  }
  query.oninput = category.onchange = filter;
  get("#clear").onclick = () => {
    query.value = category.value = "";
    filter();
    query.focus();
  };

  const picks = marketPicks(entries);
  const more = get("#more-picks");
  function showPicks(expanded: boolean) {
    get("#picks").replaceChildren(...picks.slice(0, expanded ? 8 : 4).map(e => listing(e, e.category, undefined, true)));
    more.hidden = picks.length <= 4;
    more.textContent = expanded ? "Show fewer" : `See all ${picks.length} →`;
    more.setAttribute("aria-expanded", String(expanded));
  }
  more.onclick = () => showPicks(more.getAttribute("aria-expanded") !== "true");
  showPicks(false);

  function rank() {
    const range = period.value === "month" || period.value === "all" ? period.value : "week";
    const ranked = popularPlugins(entries, range);
    get("#popular").replaceChildren(...ranked.slice(0, 10).map((e, i) => listing(e, formatCount.format(e.counts[range]), i + 1)));
  }
  period.onchange = rank;
  rank();

  function recent(field: "publishedAt" | "updatedAt") {
    return entries.filter(e => field === "publishedAt" || e.updatedAt !== e.publishedAt)
      .sort((a, b) => Date.parse(b[field]) - Date.parse(a[field]))
      .slice(0, 4).map(e => listing(e, formatDate.format(new Date(e[field]))));
  }
  get("#new").replaceChildren(...recent("publishedAt"));
  const updated = recent("updatedAt");
  get("#updated").replaceChildren(...(updated.length ? updated : [element("li", "No updates yet.")]));
  get("#catalog").hidden = false;
  filter();
}

async function share(entry: MarketEntry) {
  const url = new URL(detailPath(entry), MARKET_URL).href;
  try {
    if (navigator.share) {
      await navigator.share({ title: entry.name, url });
      return;
    }
    await navigator.clipboard.writeText(url);
    get("#share").textContent = "Link copied";
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    const input = get<HTMLInputElement>("#share-url");
    input.value = url;
    input.hidden = false;
    input.select();
  }
}

function detail(entry: MarketEntry) {
  const repo = `https://github.com/${entry.repository}`;
  const report = new URL(MARKET_REPORT);
  report.searchParams.set("plugin", entry.id);
  report.searchParams.set("commit", entry.commit);
  document.title = `${entry.name} | Gomsoon Plugins`;
  get(".site nav").hidden = true;
  get("#plugin-nav").hidden = false;
  get("#share").onclick = () => share(entry);
  get("#market").classList.add("show-detail");
  get("#submit").hidden = true;
  get("#icon").replaceChildren(artwork(entry));
  get("#icon").hidden = false;
  get("h1").textContent = entry.name;
  get("#byline").textContent = `by ${entry.author}`;
  get("#byline").hidden = false;
  const open = get<HTMLAnchorElement>("#open-app");
  open.href = `gomsoon://plugin/${encodeURIComponent(entry.id)}`;
  open.hidden = false;
  get("#description").textContent = entry.description;
  get("#previews").replaceChildren(...entry.screenshots.map((url, i) => image(url, `${entry.name} preview ${i + 1}`)));
  get("#version").textContent = entry.version;
  get("#kind").textContent = entry.category;
  get("#requests").textContent = `${formatCount.format(entry.counts.week)} in 7 days`;
  get<HTMLAnchorElement>("#github").href = repo;
  get("#about").hidden = !entry.overview.trim();
  get("#overview").textContent = entry.overview;
  const permissions = entry.permissions ?? [];
  get("#permissions").hidden = permissions.length === 0;
  get("#permission-list").replaceChildren(...permissions.map(perm => element("li", perm)));
  get<HTMLAnchorElement>("#source").href = `${repo}/tree/${entry.commit}${entry.path ? "/" + entry.path : ""}`;
  get<HTMLAnchorElement>("#report").href = report.href;
  get("#detail").hidden = false;
}

export async function loadMarketplace() {
  const notice = get("#notice");
  const retry = get("#retry");
  retry.hidden = true;
  notice.textContent = "Loading plugins…";
  let catalog;
  try {
    const response = await fetch(new URL(MARKET_URL).pathname, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error("Catalog unavailable");
    catalog = MarketCatalogSchema.parse(await response.json());
  } catch {
    notice.textContent = "Couldn’t load the marketplace. Check your connection and try again.";
    retry.hidden = false;
    retry.onclick = loadMarketplace;
    return;
  }
  const entries = catalog.entries.filter(e => !catalog.blocked.some(b => b.id === e.id && b.commit === e.commit));
  const id = new URLSearchParams(location.search).get("id");
  notice.textContent = "";
  if (id !== null) {
    const entry = entries.find(e => e.id === id);
    if (entry) detail(entry);
    else {
      const back = element("a", "Browse plugins");
      back.href = "/plugins/";
      notice.replaceChildren("This plugin is unavailable. ", back);
    }
  } else if (!entries.length) {
    get("#empty").hidden = false;
  } else {
    browse(entries);
  }
}
