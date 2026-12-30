"use client";

import { useEffect, useState } from "react";
import type { TraceSummary } from "@/lib/identity";
import { traceStamp } from "@/lib/traces";
import { VITAL_ORDER, type VitalName, clientLabel, relativeTime, vitalRating, vitalValue } from "@/lib/trace-header";
import { useTimeZone } from "@/lib/time-zone-context";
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
  const chips = [
    Number.isFinite(at) ? { key: "when", label: "Started", text: relativeTime(at, now), title: traceStamp(summary.start, tz) } : null,
    summary.release ? { key: "release", label: "Release", text: summary.release, title: summary.release } : null,
    caller ? { key: "client", label: page ? "Browser" : "Client", text: caller, title: summary.client || caller } : null,
    page?.view_path ? { key: "page", label: "Page", text: page.view_path, title: page.view_path } : null,
  ].filter((c): c is { key: string; label: string; text: string; title: string } => c !== null);
  if (chips.length === 0 && vitals.length === 0) return null;
  return (
    <div className="trh-chips" role="group" aria-label="About this trace">
      {chips.map((c) => (
        <span key={c.key} className="trh-chip" title={c.title}>
          <span className="trh-chip__label">{c.label}</span>
          <span className="trh-chip__value">{c.text}</span>
        </span>
      ))}
      {vitals.length ? (
        <span className="trh-vitals" role="group" aria-label="Web vitals of the page">
          {vitals.map((v) => {
            const rating = vitalRating(v.name as VitalName, v.value);
            return (
              <span key={v.name} className={`trh-vital is-${rating}`} title={`${v.name} ${vitalValue(v.name as VitalName, v.value)}: ${rating === "fair" ? "needs improvement" : rating}`}>
                <span className="trh-vital__name">{v.name}</span>
                <span className="trh-vital__value">{vitalValue(v.name as VitalName, v.value)}</span>
              </span>
            );
          })}
        </span>
      ) : null}
    </div>
  );
}
