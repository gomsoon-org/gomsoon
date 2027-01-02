import { useEffect, useState, type ReactNode } from "react";
import {
  MARKET_REPORT, MARKET_SUBMIT, MARKET_URL, marketPicks, marketSearch, popularPlugins,
  type MarketEntry, type PluginList,
} from "@gomsoon/protocol";
import { fetchMarketplace } from "../api";
import { useBackHandler } from "../lib/back-stack";
import { MarketInstallDialog } from "./MarketInstallDialog";
import { PermissionList } from "./PermissionList";
import { shortCommit } from "./format";
import "./marketplace.css";

type Period = "week" | "month" | "all";
const count = new Intl.NumberFormat("en-US");
const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });
const outside = { target: "_blank", rel: "noopener noreferrer" };

function Art({ entry }: { entry: MarketEntry }) {
  const hue = Array.from(entry.id).reduce((n, letter) => (n * 31 + letter.charCodeAt(0)) % 360, 0);
  return (
    <span className="market-art" aria-hidden="true"
      style={{ backgroundImage: `linear-gradient(125deg, hsl(${hue} 42% 29%), hsl(${hue + 22} 53% 49%))` }}>
      {Array.from(entry.name)[0]?.toUpperCase()}
      {entry.cover && (
        <img src={entry.cover} alt="" loading="lazy" referrerPolicy="no-referrer"
          onError={e => { e.currentTarget.hidden = true; }} />
      )}
    </span>
  );
}

function MarketDetail({ entry, action, onBack }: {
  entry: MarketEntry;
  action: ReactNode;
  onBack: () => void;
}) {
  const [shareState, setShareState] = useState<"ready" | "copied" | "manual">("ready");
  const shareUrl = new URL("/plugins/?id=" + encodeURIComponent(entry.id), MARKET_URL).href;
  const repo = "https://github.com/" + entry.repository;
  const source = repo + "/tree/" + entry.commit + (entry.path ? "/" + entry.path : "");
  const report = new URL(MARKET_REPORT);
  report.searchParams.set("plugin", entry.id);
  report.searchParams.set("commit", entry.commit);
  const share = async () => {
    try {
      if (navigator.share) return await navigator.share({ title: entry.name, url: shareUrl });
      await navigator.clipboard.writeText(shareUrl);
      setShareState("copied");
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) setShareState("manual");
    }
  };

  return (
    <article className="market market-detail">
      <header className="plg-nav">
        <button type="button" autoFocus onClick={onBack}>‹ Marketplace</button>
        <button type="button" onClick={() => void share()}>
          {shareState === "copied" ? "Link copied" : "Share ↗"}
        </button>
      </header>
      {shareState === "manual" && (
        <input className="gm-input" readOnly autoFocus aria-label="Share link" value={shareUrl}
          onFocus={event => event.currentTarget.select()} />
      )}
      <div className="market-line">
        <Art entry={entry} />
        <div className="market-copy">
          <h1>{entry.name}</h1>
          <span>by {entry.author}</span>
        </div>
        {action}
      </div>
      {entry.description && <p>{entry.description}</p>}
      {entry.screenshots.length > 0 && (
        <div className="market-previews">
          {entry.screenshots.map((url, i) => (
            <img key={i} src={url} alt={`${entry.name} preview ${i + 1}`} loading="lazy" referrerPolicy="no-referrer"
              onError={e => { e.currentTarget.hidden = true; }} />
          ))}
        </div>
      )}
      <dl className="market-facts">
        <div><dt>Version</dt><dd>{entry.version}</dd></div>
        <div><dt>Category</dt><dd>{entry.category}</dd></div>
        <div><dt>Commit</dt><dd><code>{shortCommit(entry.commit)}</code></dd></div>
        <div><dt>Install requests</dt><dd>{count.format(entry.counts.week)} this week</dd></div>
        <div><dt className="gm-sr-only">Repository</dt><dd><a href={repo} {...outside}>GitHub ↗</a></dd></div>
      </dl>
      {entry.permissions && entry.permissions.length > 0 && (
        <section className="market-permissions" aria-label="Declared permissions">
          <h2>Declared permissions</h2>
          <PermissionList permissions={entry.permissions} />
        </section>
      )}
      {entry.overview && (
        <section>
          <h2>How it works</h2>
          <p className="market-overview">{entry.overview}</p>
        </section>
      )}
      <footer className="market-line">
        <a href={source} {...outside}>View source ↗</a>
        <a href={report.href} {...outside}>Report plugin</a>
      </footer>
    </article>
  );
}

export function Marketplace(props: {
  navigation: ReactNode;
  list: PluginList | null;
  link: { id: string } | null;
  onManage: (id: string) => void;
  onInstalled: () => void;
  onFailedUnseen: (message: string) => void;
}) {
  const { list, link } = props;
  const [entries, setEntries] = useState<MarketEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [period, setPeriod] = useState<Period>("week");
  const [expanded, setExpanded] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setError(null);
    void fetchMarketplace().then(
      next => { if (current) setEntries(next); },
      err => { if (current) setError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { current = false; };
  }, [retry]);

  // A link only selects a catalog entry. The final button in the dialog is the only install path.
  useEffect(() => {
    if (!link) return;
    setDetailId(link.id);
    setConfirmId(link.id);
  }, [link]);

  const installed = new Set(list?.plugins.map(plugin => plugin.id));
  const detail = entries?.find(e => e.id === detailId);
  const confirm = entries?.find(e => e.id === confirmId && !installed.has(e.id));
  const back = () => { setDetailId(null); setConfirmId(null); };
  useBackHandler(Boolean(detail && !(confirm && list)), back);

  const action = (entry: MarketEntry, primary = false) => {
    const manage = installed.has(entry.id);
    return (
      <button type="button" className={primary ? "gm-primary-btn market-primary" : "gm-ghost-btn"}
        disabled={!list} aria-label={`${manage ? "Manage" : "Install"} ${entry.name}`}
        onClick={() => manage ? props.onManage(entry.id) : setConfirmId(entry.id)}>
        {manage ? "Manage" : primary ? "Install…" : "Install"}
      </button>
    );
  };

  const listings = (items: MarketEntry[], kind: "pick" | "popular" | "publishedAt" | "updatedAt" | "result") => (
    <ol className={kind === "pick" ? "market-cards" : "market-rows"}>
      {items.map((entry, i) => (
        <li key={entry.id}>
          <button type="button" className="market-view" aria-label={`View ${entry.name}`}
            onClick={() => setDetailId(entry.id)}>
            {kind === "popular" && <span className="market-rank">{i + 1}</span>}
            <Art entry={entry} />
            <span className="market-copy">
              <strong>{entry.name}</strong>
              <span className="market-description">{entry.description}</span>
              <span className="market-category">{entry.category}</span>
            </span>
          </button>
          {kind === "popular" && <span>{count.format(entry.counts[period])}</span>}
          {(kind === "updatedAt" || kind === "publishedAt") && <span>{date.format(new Date(entry[kind]))}</span>}
          {kind === "pick" && <span className="market-tag">{entry.category}</span>}
          {action(entry)}
        </li>
      ))}
    </ol>
  );

  const browse = (all: MarketEntry[]) => {
    if (query.trim() || category) {
      const results = marketSearch(all.filter(e => !category || category === e.category), query);
      return (
        <section aria-label="Results">
          <div className="market-line">
            <h2>Results ({results.length})</h2>
            <button type="button" className="market-link" onClick={() => { setQuery(""); setCategory(""); }}>
              Clear filters
            </button>
          </div>
          {results.length ? listings(results, "result") : <p>No plugins match these filters.</p>}
        </section>
      );
    }
    if (!all.length) return <p>No plugins have been published yet.</p>;
    const picks = marketPicks(all);
    const recent = (field: "publishedAt" | "updatedAt") => all
      .filter(e => field === "publishedAt" || e.publishedAt !== e.updatedAt)
      .sort((a, b) => Date.parse(b[field]) - Date.parse(a[field]))
      .slice(0, 4);
    const updated = recent("updatedAt");
    return (
      <>
        <section aria-label="Today’s picks">
          <div className="market-line">
            <h2>Today’s picks</h2>
            {picks.length > 4 && (
              <button type="button" className="market-link" aria-expanded={expanded}
                aria-label={expanded ? "Show fewer" : "See all " + picks.length}
                onClick={() => setExpanded(!expanded)}>
                {expanded ? "Show fewer" : `See all ${picks.length} →`}
              </button>
            )}
          </div>
          {listings(picks.slice(0, expanded ? 8 : 4), "pick")}
        </section>
        <section aria-label="Popular">
          <div className="market-line">
            <h2>Popular</h2>
            <select className="market-period" aria-label="Popularity period" value={period}
              onChange={event => setPeriod(event.target.value as Period)}>
              <option value="week">7 days</option>
              <option value="month">30 days</option>
              <option value="all">All time</option>
            </select>
            <span className="market-count-label">Install requests</span>
          </div>
          {listings(popularPlugins(all, period).slice(0, 10), "popular")}
        </section>
        <section aria-label="New">
          <h2>New</h2>
          {listings(recent("publishedAt"), "publishedAt")}
        </section>
        <section aria-label="Recently updated">
          <h2>Recently updated</h2>
          {updated.length ? listings(updated, "updatedAt") : <p>No updates yet.</p>}
        </section>
      </>
    );
  };

  return (
    <>
      {detail ? (
        <MarketDetail key={detail.id} entry={detail} onBack={back} action={action(detail, true)} />
      ) : (
        <>
          {props.navigation}
          <div className="market">
            <div className="market-line">
              <h2 className="market-title">Marketplace</h2>
              <a href={MARKET_SUBMIT} {...outside}>Submit a plugin ↗</a>
            </div>
            <div className="market-line market-search">
              <input type="search" className="gm-input" placeholder="Search plugins" aria-label="Search plugins"
                value={query} onChange={event => setQuery(event.target.value)} />
              <label className="gm-input market-filter">
                <span aria-hidden="true">{category}</span>
                <select aria-label="Category" value={category}
                  onChange={event => setCategory(event.target.value)}>
                  <option value="">All categories</option>
                  {Array.from(new Set(entries?.map(e => e.category))).sort().map(value =>
                    <option key={value} value={value}>{value}</option>,
                  )}
                </select>
              </label>
            </div>
            {error ? (
              <div className="gm-banner error" role="alert">
                <span className="plg-wrap">Could not load marketplace. {error}</span>
                <button type="button" className="gm-ghost-btn" onClick={() => setRetry(retry + 1)}>Retry</button>
              </div>
            ) : !entries ? (
              <p role="status">Loading marketplace…</p>
            ) : (
              <>
                {detailId && (
                  <div className="gm-banner error" role="alert">
                    This plugin is unavailable.
                    <button type="button" className="gm-ghost-btn" onClick={back}>Dismiss</button>
                  </div>
                )}
                {browse(entries)}
              </>
            )}
          </div>
        </>
      )}
      {confirm && list && (
        <MarketInstallDialog key={"install-" + confirm.id} entry={confirm} list={list}
          onClose={() => setConfirmId(null)} onInstalled={props.onInstalled} onFailedUnseen={props.onFailedUnseen} />
      )}
    </>
  );
}
