"use client";

import { type ReactNode, useEffect, useState } from "react";
import type { TraceSummary } from "@/lib/identity";
import { traceStamp } from "@/lib/traces";
import { VITAL_ORDER, type VitalName, clientLabel, relativeTime, vitalRating, vitalValue } from "@/lib/trace-header";
import { useTimeZone } from "@/lib/time-zone-context";
import { VITAL_MEANING } from "@/lib/trace-vitals";
import { Tip } from "../explore/tip";
import "./header-tabs.css";

/**
 * The line under the trace's title: when it started, as "2 hr ago" (the time itself on hover),
 * the release, who called (a browser or a tool), and, when real user monitoring linked the trace
 * to a browser page, that page and its web vitals, coloured only when they are not good. A chip
 * without a value is left out; nothing at all leaves the line out.
 */
export function TraceChips({ summary }: { summary: TraceSummary }) {
  const tz = useTimeZone();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);
  const at = Date.parse(summary.start);
  const page = summary.browser;
  const caller = page?.browser_name ? `${page.browser_name}${page.browser_version ? ` ${page.browser_version}` : ""}` : clientLabel(summary.client ?? "");
  const vitals = page ? VITAL_ORDER.flatMap((name) => page.vitals.filter((v) => v.name === name)) : [];
  type Chip = { key: string; label: string; icon?: ReactNode; text: string; title: string };
  const chips = ([
    Number.isFinite(at) ? { key: "when", label: "Started", text: relativeTime(at, now), title: traceStamp(summary.start, tz) } : null,
    summary.release ? { key: "release", label: "Release", text: summary.release, title: summary.release } : null,
    // Who called: an icon (a browser, or a tool such as curl) before its name, no word for it.
    caller ? { key: "client", label: page ? "Browser" : "Client", icon: page ? <BrowserGlyph /> : <ToolGlyph />, text: caller, title: `${page ? "Browser" : "Called by"}: ${summary.client || caller}` } : null,
    page?.view_path ? { key: "page", label: "Page", text: page.view_path, title: page.view_path } : null,
  ] as (Chip | null)[]).filter((c): c is Chip => c !== null);
  if (chips.length === 0 && vitals.length === 0) return null;
  return (
    <div className="trh-chips" role="group" aria-label="About this trace">
      {chips.map((c) => (
        <span key={c.key} className="trh-chip" title={c.title}>
          {c.icon ? (
            <span className="trh-chip__icon" aria-label={c.label} role="img">
              {c.icon}
            </span>
          ) : (
            <span className="trh-chip__label">{c.label}</span>
          )}
          <span className="trh-chip__value">{c.text}</span>
        </span>
      ))}
      {vitals.length ? (
        <span className="trh-vitals" role="group" aria-label="Web vitals of the page">
          {vitals.map((v) => {
            const rating = vitalRating(v.name as VitalName, v.value);
            return (
              <Tip key={v.name} label={`${v.name} · ${vitalValue(v.name as VitalName, v.value)} · ${rating === "fair" ? "needs improvement" : rating} — ${VITAL_MEANING[v.name as keyof typeof VITAL_MEANING] ?? ""}`}>
                <span className={`trh-vital is-${rating}`}>
                  <span className="trh-vital__name">{v.name}</span>
                  <span className="trh-vital__value">{vitalValue(v.name as VitalName, v.value)}</span>
                </span>
              </Tip>
            );
          })}
        </span>
      ) : null}
    </div>
  );
}

/** A browser window. */
function BrowserGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12M8 2c1.8 1.7 2.6 3.7 2.6 6S9.8 12.3 8 14M8 2C6.2 3.7 5.4 5.7 5.4 8S6.2 12.3 8 14" />
    </svg>
  );
}

/** A tool or script (curl, an SDK). */
function ToolGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M5 7l2 1.5L5 10M8.5 10.5H11" />
    </svg>
  );
}
