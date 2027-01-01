import {
  createContext,
  useContext,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  type ReactNode,
} from "react";
import type { UsageAccount, UsageWindow, ProviderId } from "@gomsoon/protocol";
import { fetchUsage } from "../api";
import { providerName } from "../lib/provider-labels";
import { useBackHandler } from "../lib/back-stack";
import { useNow } from "../lib/use-now";
import {
  accountKey,
  itemKey,
  amount,
  color,
  defaultPins,
  fitCount,
  ordered,
  preferences,
  duration,
  shortLabel,
  menuReading,
  type Preferences,
} from "./model";
import { History } from "./History";
import "./usage.css";

interface Context extends Preferences {
  accounts: UsageAccount[];
  open: () => void;
  failed: boolean;
}
const Usage = createContext<Context | null>(null);
export const useUsage = () => useContext(Usage);

function initial(key: string) {
  return {
    key,
    prefs: preferences(key),
    accounts: [] as UsageAccount[],
    busy: false,
    refreshing: new Set<string>(),
    errors: new Set<string>(),
    failed: false,
    open: false,
  };
}

export function UsageProvider({
  host,
  connected,
  children,
}: {
  host: string;
  connected: boolean;
  children: ReactNode;
}) {
  const key = "gomsoon.usage.v1." + host;
  const [state, set] = useState(() => initial(key));
  // Reset synchronously so a paired host can never paint the previous host's labels.
  if (state.key !== key) set(initial(key));
  const { accounts, prefs, failed, busy, open } = state;
  const request = useRef<((account?: UsageAccount) => void) | null>(null);
  const update = useCallback(
    (patch: Partial<Preferences>) => set((s) => ({ ...s, prefs: { ...s.prefs, ...patch } })),
    [],
  );
  useEffect(() => {
    if (state.key === key)
      try {
        localStorage.setItem(key, JSON.stringify(prefs));
      } catch {
        /* Session only. */
      }
  }, [prefs, key, state.key]);

  useEffect(() => {
    let live = true,
      inFlight = false,
      retried = false;
    let retry: number | undefined;
    const pending = new Set<string>();
    let pollDue = false;
    async function refreshOne(account: UsageAccount) {
      const id = accountKey(account);
      if (!live || inFlight || pending.has(id)) return;
      pending.add(id);
      set((s) => ({ ...s, refreshing: new Set(s.refreshing).add(id) }));
      let result: UsageAccount | undefined;
      try {
        const snapshot = await fetchUsage(account);
        result = snapshot.accounts.find((a) => accountKey(a) === id);
      } catch {
        // Keep the last reading and report the failure on this card only.
      }
      if (!live) return;
      pending.delete(id);
      const refreshing = new Set(pending);
      set((s) => {
        const errors = new Set(s.errors);
        if (result) errors.delete(id);
        else errors.add(id);
        return {
          ...s, refreshing, errors,
          accounts: s.accounts.map((a) => result && accountKey(a) === id ? result : a),
        };
      });
      if (!pending.size && pollDue) poll();
    }
    async function load(manual = false) {
      if (pending.size) {
        pollDue = true;
        return;
      }
      pollDue = false;
      if (!live || inFlight || document.hidden) return;
      inFlight = true;
      set((s) => ({ ...s, busy: true, refreshing: new Set<string>() }));
      let missing = true;
      try {
        const { accounts } = await fetchUsage(manual);
        if (!live) return;
        missing = accounts.some((a) => a.status === "unavailable") || !accounts.length;
        set((s) => ({ ...s, accounts, busy: false, failed: false, errors: new Set<string>() }));
      } catch {
        if (live) set((s) => ({ ...s, busy: false, failed: true }));
      } finally {
        inFlight = false;
      }
      if (live && missing && !retried) {
        retried = true;
        retry = window.setTimeout(poll, 12000);
      }
    }
    const poll = () => void load();
    request.current = (account) => account ? void refreshOne(account) : void load(true);
    poll();
    const timer = window.setInterval(poll, 60000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.clearTimeout(retry);
      document.removeEventListener("visibilitychange", poll);
      request.current = null;
    };
  }, [key, connected]);

  const show = () => set((s) => ({ ...s, open: true }));
  return (
    <Usage.Provider value={{ ...prefs, accounts, open: show, failed }}>
      {children}
      {open && (
        <Panel
          busy={busy}
          update={update}
          refreshing={state.refreshing}
          errors={state.errors}
          refresh={(account) => request.current?.(account)}
          close={() => set((s) => ({ ...s, open: false }))}
        />
      )}
    </Usage.Provider>
  );
}

function Icon({ provider }: { provider: ProviderId }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
    >
      {provider === "claude" ? (
        Array.from({ length: 12 }, (_, i) => (
          <path key={i} d="M12 2v10" transform={`rotate(${i * 30} 12 12)`} />
        ))
      ) : provider === "codex" ? (
        <path d="M7 19H6a5 5 0 0 1-1-10 7 7 0 0 1 14 1 4.5 4.5 0 0 1-1 9h-4M9 10l3 3-3 3" />
      ) : provider === "antigravity" ? (
        <path strokeWidth="4" d="M2 19C7 19 8 5 12 5S17 19 22 19" />
      ) : (
        <path fill="currentColor" d="M12 2Q13 11 22 12Q13 13 12 22Q11 13 2 12Q11 11 12 2Z" />
      )}
    </svg>
  );
}

function Percent({ a, w }: { a: UsageAccount; w?: UsageWindow }) {
  const { used, failed } = useUsage()!;
  const stale = failed || a.status === "stale";
  return (
    <b
      title={`${a.label} · ${w?.label ?? "Unavailable"}${stale ? " · Stale" : ""}`}
      style={{ color: w ? color(w.remaining) : undefined }}
    >
      {w ? (stale ? "~" : "") + amount(w.remaining, used) + "%" : "—"}
    </b>
  );
}

export function UsagePercent({
  provider,
  accountId,
  model,
}: {
  provider: ProviderId;
  accountId?: string | null;
  model?: string;
}) {
  const { accounts } = useUsage()!;
  const reading = menuReading(accounts, provider, accountId, model);
  return reading ? <Percent {...reading} /> : <span>—</span>;
}

function pinned(usage: Context) {
  const pins = usage.pins ?? defaultPins(usage.accounts);
  return ordered(usage.accounts, usage.order).flatMap((a) =>
    a.windows.filter((w) => pins.includes(itemKey(a, w))).map((w) => ({ a, w })),
  );
}

export function UsageStrip() {
  const usage = useUsage();
  const ref = useRef<HTMLButtonElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const items = usage ? pinned(usage) : [];
  const multiple = new Set(items.map((x) => x.a.provider)).size < items.length;
  const [count, setCount] = useState(items.length);
  const measureKey = usage
    ? items
        .map(
          ({ a, w }) =>
            `${itemKey(a, w)}:${multiple ? shortLabel(w) : ""}:${a.status}:${amount(w.remaining, usage.used)}`,
        )
        .join("|") + `|${usage.failed ? 1 : 0}`
    : "";

  useLayoutEffect(() => {
    const el = ref.current;
    const measureEl = measureRef.current;
    if (!el || !measureEl) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const gap = parseFloat(style.columnGap) || parseFloat(style.gap) || 9;
      const availableWidth = el.getBoundingClientRect().width - padding;
      const itemWidths = Array.from(
        measureEl.querySelectorAll<HTMLElement>("[data-usage-measure-item]"),
        (node) => node.getBoundingClientRect().width,
      );
      const badgeWidth =
        measureEl.querySelector<HTMLElement>("[data-usage-measure-overflow]")?.getBoundingClientRect().width ?? 0;
      const next = fitCount(availableWidth, itemWidths, gap, () => badgeWidth);
      setCount((prev) => (prev === next ? prev : next));
    };
    measure();
    let live = true;
    const fontsReady = document.fonts?.ready;
    if (fontsReady) void fontsReady.then(() => live && measure());
    if (typeof ResizeObserver === "undefined") {
      return () => {
        live = false;
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [measureKey]);

  if (!usage) return null;
  const visibleCount = items.length ? Math.max(1, Math.min(items.length, count || items.length)) : 0;
  const label = items
    .map(({ a, w }) =>
      [providerName(a.provider), a.label, w.label, amount(w.remaining, usage.used) + "%"].join(" "),
    )
    .join(", ");
  return (
    <button
      type="button"
      ref={ref}
      className="usage-strip"
      aria-label={`Usage · ${usage.used ? "Used" : "Remaining"} ${label}`}
      aria-haspopup="dialog"
      onClick={usage.open}
    >
      {!items.length && (usage.failed ? "Usage unavailable" : "Usage")}
      {items.slice(0, visibleCount).map(({ a, w }) => (
        <span key={itemKey(a, w)} title={a.label + " · " + w.label}>
          <Icon provider={a.provider} />
          {multiple && <small>{shortLabel(w)}</small>}
          <Percent a={a} w={w} />
        </span>
      ))}
      {items.length > visibleCount && <small>+{items.length - visibleCount}</small>}
      {items.length > 0 && (
        <span ref={measureRef} className="usage-strip-measure" aria-hidden="true">
          {items.map(({ a, w }) => (
            <span key={itemKey(a, w)} data-usage-measure-item="">
              <Icon provider={a.provider} />
              {multiple && <small>{shortLabel(w)}</small>}
              <Percent a={a} w={w} />
            </span>
          ))}
          <small data-usage-measure-overflow="">+{Math.max(1, items.length - 1)}</small>
        </span>
      )}
    </button>
  );
}

export function AccountStatusNote({ account }: { account: UsageAccount }) {
  if (account.status === "ready") return null;
  if (account.status === "reauth_required") {
    const canRefreshRecover = account.provider === "antigravity";
    return (
      <>
        <small className="usage-status-warn">
          {canRefreshRecover ? "Re-login or verification needed" : "Re-login needed"}
        </small>
        <small className="usage-status-detail">
          {canRefreshRecover
            ? account.error
              ? `${account.error} Press Refresh after verifying.`
              : "Press Refresh after verifying."
            : account.error || "Reconnect in Settings → Accounts."}
        </small>
      </>
    );
  }
  return (
    <small>
      {
        {
          stale: "Stale · Last known usage",
          disconnected: "Not connected · No usage data",
          unavailable: "Usage unavailable",
        }[account.status]
      }
    </small>
  );
}

function Panel({
  busy,
  refreshing,
  errors,
  update,
  refresh,
  close,
}: {
  busy: boolean;
  refreshing: Set<string>;
  errors: Set<string>;
  update: (p: Partial<Preferences>) => void;
  refresh: (account?: UsageAccount) => void;
  close: () => void;
}) {
  const usage = useUsage()!;
  const { used, failed } = usage;
  const accounts = ordered(usage.accounts, usage.order);
  const pins = usage.pins ?? defaultPins(usage.accounts);
  const [history, setHistory] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const source = useRef<string | null>(null);
  const now = useNow(true);
  useBackHandler(true, close);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  function move(id: string, to: number) {
    const order = accounts.map(accountKey),
      from = order.indexOf(id);
    if (from < 0 || to < 0 || to >= order.length) return;
    order.splice(from, 1);
    order.splice(to, 0, id);
    update({ order });
  }
  return (
    <dialog
      ref={dialog}
      className="gm-dialog usage-dialog"
      aria-label="Usage"
      onClose={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="usage-body">
        <div className="usage-line">
          <h2>Usage</h2>
          <button disabled={busy || refreshing.size > 0} onClick={() => refresh()}>
            {busy ? "Refreshing…" : "Refresh"}
          </button>
          <button onClick={close}>Done</button>
        </div>
        <div className="usage-line">
          <button aria-pressed={!history} onClick={() => setHistory(false)}>
            Accounts
          </button>
          <button aria-pressed={history} onClick={() => setHistory(true)}>
            History
          </button>
          <select
            aria-label="Display"
            value={used ? "used" : "remaining"}
            onChange={(e) => update({ used: e.target.value === "used" })}
          >
            <option value="remaining">Remaining</option>
            <option value="used">Used</option>
          </select>
        </div>
        {failed && (
          <p role="status">
            {accounts.length ? "Refresh failed · Showing last readings" : "Usage unavailable"}
          </p>
        )}
        {history ? (
          <History accounts={accounts} used={used} />
        ) : (
          <>
            {!accounts.length && !failed && <p>{busy ? "Loading…" : "No usage data"}</p>}
            {accounts.map((a, i) => (
              <section
                key={accountKey(a)}
                className="usage-card"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (source.current) move(source.current, i);
                  source.current = null;
                }}
              >
                <div className="usage-line">
                  <span
                    className="usage-handle"
                    draggable
                    onDragStart={(e) => {
                      source.current = accountKey(a);
                      e.dataTransfer.setData("text/plain", "move");
                    }}
                    onDragEnd={() => (source.current = null)}
                  >
                    ⠿
                  </span>
                  <Icon provider={a.provider} />
                  <b>{providerName(a.provider)}</b>
                  <small>{a.label}</small>
                  <button
                    className="usage-refresh"
                    aria-label={`Refresh ${providerName(a.provider)} · ${a.label}`}
                    title={`Refresh ${a.label}`}
                    aria-busy={refreshing.has(accountKey(a))}
                    disabled={busy || refreshing.has(accountKey(a)) || a.status === "disconnected"}
                    onClick={() => refresh(a)}
                  >
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M20 5v6h-6M20 11a8 8 0 1 0-1.5 6" />
                    </svg>
                  </button>
                  <button aria-label="Move up" disabled={!i} onClick={() => move(accountKey(a), i - 1)}>
                    ↑
                  </button>
                  <button
                    aria-label="Move down"
                    disabled={i === accounts.length - 1}
                    onClick={() => move(accountKey(a), i + 1)}
                  >
                    ↓
                  </button>
                </div>
                {errors.has(accountKey(a)) && (
                  <small role="status" className="usage-status-warn">Refresh failed · Showing last reading</small>
                )}
                <AccountStatusNote account={a} />
                {a.windows.map((w) => {
                  const id = itemKey(a, w),
                    on = pins.includes(id);
                  const stale = a.status === "stale" || failed;
                  return (
                    <div key={id} className="usage-window">
                      <div className="usage-line">
                        <button
                          aria-label={`Pin ${a.label} ${w.label}`}
                          aria-pressed={on}
                          onClick={() => update({ pins: on ? pins.filter((k) => k !== id) : [...pins, id] })}
                        >
                          <svg
                            width="18"
                            height="18"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            fill={on ? "currentColor" : "none"}
                          >
                            <path d="M7 3h10v2l-1 1v6l3 3v1H5v-1l3-3V6L7 5Z M12 16v6" />
                          </svg>
                        </button>
                        <span>{w.label}</span>
                        <small>
                          {w.resetsAt == null
                            ? "Reset unknown"
                            : w.resetsAt <= now
                              ? "Reset due"
                              : "Resets in " + duration(w.resetsAt - now)}
                        </small>
                        <Percent a={a} w={w} />
                      </div>
                      <div className="usage-track">
                        <div
                          style={{ width: amount(w.remaining, used) + "%", background: color(w.remaining) }}
                        />
                      </div>
                      {stale ? (
                        <small>Last seen {new Date(w.observedAt).toLocaleString()}</small>
                      ) : w.remaining === 0 ? (
                        <small>Limit reached</small>
                      ) : w.runsOutAt && w.runsOutAt > now ? (
                        <small style={{ color: "#ffc375" }}>
                          May run out in {duration(w.runsOutAt - now)} at this pace
                        </small>
                      ) : null}
                    </div>
                  );
                })}
              </section>
            ))}
            {accounts.some((a) => a.windows.some((w) => w.history.length < 2)) && (
              <p>
                <small>Forecasts appear after enough readings in the same reset period.</small>
              </p>
            )}
            <small>Pin limits · Drag or use arrows to reorder</small>
          </>
        )}
      </div>
    </dialog>
  );
}
