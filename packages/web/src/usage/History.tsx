import { useState } from "react";
import type { UsageAccount } from "@gomsoon/protocol";
import { PROVIDER_LABELS } from "../lib/provider-labels";
import { amount, itemKey, period, segments } from "./model";

const colors = ["#ffc375", "#8bc5ff", "#ff9189", "#87dfb5", "#cdadff", "#efd768"];
const dashes = ["6 3", "", "2 3"];

export function History({ accounts, used }: { accounts: UsageAccount[]; used: boolean }) {
  const [chosen, choose] = useState("10080");
  const [hidden, hide] = useState<string[]>([]);
  const rows = accounts.flatMap((a) => a.windows.map((w) => ({ a, w, key: itemKey(a, w) })));
  const periods = new Set(rows.map(({ w }) => period(w)));
  const selected = periods.has(chosen) ? chosen : periods.values().next().value;
  const lines = rows
    .filter(({ w }) => period(w) === selected)
    .map(({ a, w, key }, i) => ({
      key,
      label: [PROVIDER_LABELS[a.provider], a.label, w.label, a.status === "stale" ? "Stale" : ""]
        .filter(Boolean)
        .join(" · "),
      parts: segments(w),
      last: w,
      color: colors[i % colors.length],
      dash: dashes[i % dashes.length],
    }));
  if (!lines.length) return <p>No usage history</p>;
  const visible = lines.filter((l) => !hidden.includes(l.key));
  const active = visible.length ? visible : lines;
  const start = Math.min(...lines.map((l) => l.parts[0][0].at));
  const end = Math.max(...lines.map((l) => l.last.observedAt));
  const x = (at: number) => (end === start ? 174 : 34 + (280 * (at - start)) / (end - start));
  const y = (v: number) => 12 + 1.3 * (used ? 100 - v : v);
  const stamp = (at: number) =>
    new Date(at).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  return (
    <>
      <div className="usage-line">
        <small>
          {stamp(start)}
          {start !== end && " – " + stamp(end)}
        </small>
        <select
          aria-label="Window"
          value={selected}
          onChange={(e) => {
            choose(e.target.value);
            hide([]);
          }}
        >
          {[...periods].map((p) => (
            <option key={p} value={p}>
              {p === "10080"
                ? "Weekly"
                : p === "300"
                  ? "5 hours"
                  : rows.find((r) => period(r.w) === p)?.w.label}
            </option>
          ))}
        </select>
      </div>
      <svg
        className="usage-chart"
        role="img"
        aria-label={`Usage history, percent ${used ? "used" : "remaining"}`}
        viewBox="0 0 324 171"
      >
        {[0, 25, 50, 75, 100].map((v) => (
          <g key={v}>
            <text x="0" y={146 - v * 1.3}>
              {v}%
            </text>
            <path stroke="var(--gm-border-strong)" d={`M34 ${142 - v * 1.3}h280`} />
          </g>
        ))}
        {active.map((l) => {
          return (
            <g key={l.key}>
              <title>{l.label}</title>
              {l.parts.map((points) => {
                const last = points.at(-1)!;
                return (
                  <g key={points[0].at}>
                    {points.length > 1 && (
                      <polyline
                        fill="none"
                        stroke={l.color}
                        strokeWidth="2.5"
                        strokeDasharray={l.dash}
                        points={points.map((p) => x(p.at) + "," + y(p.remaining)).join(" ")}
                      />
                    )}
                    <circle cx={x(last.at)} cy={y(last.remaining)} r="3" fill={l.color} />
                  </g>
                );
              })}
            </g>
          );
        })}
        {(start === end ? [0.5] : [0, 0.25, 0.5, 0.75, 1]).map((t) => {
          const at = start + t * (end - start);
          return (
            <text key={t} x={x(at)} y="162" textAnchor={t === 1 ? "end" : "middle"}>
              {end - start > 86400000
                ? new Date(at).toLocaleDateString(undefined, { month: "numeric", day: "numeric" })
                : new Date(at).toTimeString().slice(0, 5)}
            </text>
          );
        })}
      </svg>
      {lines.map((l, i) => (
        <button
          key={l.key}
          className="usage-key"
          aria-pressed={active.includes(l)}
          disabled={active.length === 1 && active.includes(l)}
          onClick={() =>
            hide(lines.filter((v) => (v === l ? active.includes(v) : !active.includes(v))).map((v) => v.key))
          }
        >
          <span style={{ color: l.color }}>{["┅", "━", "┈"][i % 3]}</span>
          {l.label}
          <b>{amount(l.last.remaining, used)}%</b>
        </button>
      ))}
      <small>
        {start === end
          ? "Only one reading so far."
          : lines.length > 1
            ? "Tap an account to hide or show its line."
            : ""}
      </small>
    </>
  );
}
