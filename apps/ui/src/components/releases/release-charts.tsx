"use client";

import Link from "next/link";
import { useRef } from "react";
import { formatCount } from "@/lib/first-data";
import type { ReleasePoint, TrafficPoint } from "@/lib/identity";
import { type BarKind, type ReleaseMarker, axisTicks, formatWhen, markerX, pct, rateTop, serverBarKinds } from "@/lib/releases";
import { useTimeZone } from "@/lib/time-zone-context";
import "./marker.css";

/** The space between two bars, in px. */
const GAP = 1;

/**
 * Plots draw in a fixed viewBox stretched to the card's width (`preserveAspectRatio="none"`), and
 * flags sit at a percentage, so the server render is already right and nothing is measured.
 */
const W = 1000;
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  return [ref, W] as const;
}

/** The span a chart covers: its first bucket's start to its last bucket's end. */
function spanOf(points: readonly { ts: string }[]): { from: number; to: number; step: number } {
  const first = Date.parse(points[0]?.ts ?? "");
  const last = Date.parse(points[points.length - 1]?.ts ?? "");
  const step = points.length > 1 ? (last - first) / (points.length - 1) : 60_000;
  return { from: first, to: last + step, step };
}

function Axis({ from, to }: { from: number; to: number; width?: number }) {
  const tz = useTimeZone();
  const ticks = axisTicks(from, to, tz, 8);
  return (
    <div className="rel-axis" aria-hidden="true">
      {ticks.map((t, i) => (
        <span key={t.at} className={i === 0 ? "is-start" : i === ticks.length - 1 ? "is-end" : undefined} style={{ left: `${t.at * 100}%` }}>
          {t.text}
        </span>
      ))}
    </div>
  );
}

/** A release marker, with the release's page when the flag links there. */
export type LinkedMarker = ReleaseMarker & { href?: string };

/** The release flags over a plot: a dashed line and the version (a link when `href` is given). */
export function Markers({ markers, from, to, width, tall = false }: { markers: readonly LinkedMarker[]; from: number; to: number; width: number; tall?: boolean }) {
  return (
    <>
      {markers.map((m) => {
        const x = markerX(m.at, from, to, width);
        if (x === null) return null;
        const end = width - x < 70;
        return (
          <span key={m.id} className={`rel-marker${end ? " rel-marker--end" : ""}${tall ? " rel-marker--tall" : ""}`} style={{ left: `${(x / width) * 100}%` }}>
            {m.href ? (
              <Link className="rel-marker__flag" href={m.href} title={`${m.version} first served traffic here`} onPointerDown={(e) => e.stopPropagation()}>
                {m.version}
              </Link>
            ) : (
              <span className="rel-marker__flag">{m.version}</span>
            )}
          </span>
        );
      })}
    </>
  );
}

function Grid({ w, h }: { w: number; h: number }) {
  return (
    <>
      {[0, 1 / 3, 2 / 3].map((f) => (
        <line key={f} className="rel-grid" x1={0} x2={w} y1={Math.round(f * (h - 1)) + 0.5} y2={Math.round(f * (h - 1)) + 0.5} />
      ))}
      <line className="rel-grid" x1={0} x2={w} y1={h - 0.5} y2={h - 0.5} />
    </>
  );
}

/**
 * The list's requests strip (Figma RL1 "Chart · Requests"): requests per bucket as neutral bars,
 * with a flag where each release first served traffic.
 */
export function RequestsStrip({ points, markers, rangeText }: { points: readonly TrafficPoint[]; markers: readonly LinkedMarker[]; rangeText: string }) {
  const tz = useTimeZone();
  const [ref, w] = useWidth();
  const H = 56;
  const n = points.length;
  const { from, to } = spanOf(points);
  const top = Math.max(1, ...points.map((p) => p.requests));
  const slot = n ? w / n : w;
  const total = points.reduce((s, p) => s + p.requests, 0);
  return (
    <figure className="rel-chart" aria-label={`Requests over the ${rangeText}: ${formatCount(total)}, with ${markers.length} release ${markers.length === 1 ? "marker" : "markers"}`}>
      <figcaption className="rel-chart__head">
        <span className="rel-chart__title">Requests</span>
        <span className="rel-chart__value">{rangeText.replace(/^last /, "")} · markers show when each release first served traffic</span>
      </figcaption>
      <div className="rel-plot" ref={ref} style={{ height: H }}>
        <svg width="100%" height={H} viewBox={`0 0 ${w} ${H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <Grid w={w} h={H} />
          {points.map((p, i) => {
            const h = p.requests > 0 ? Math.max(1, (p.requests / top) * (H - 2)) : 0;
            return (
              <g key={p.ts}>
                {h ? <rect className="rel-bar-n" x={i * slot} y={H - h} width={Math.max(1, slot - GAP)} height={h} /> : null}
                <rect className="rel-bar-hit" x={i * slot} y={0} width={slot} height={H}>
                  <title>{`${formatWhen(p.ts, tz)}: ${formatCount(p.requests)} requests`}</title>
                </rect>
              </g>
            );
          })}
        </svg>
        <Markers markers={markers} from={from} to={to} width={w} />
      </div>
      <Axis from={from} to={to} width={w} />
    </figure>
  );
}

/**
 * A release's 5xx rate per bucket (Figma RL2): grey before the release reached the environment,
 * red where it ran above the previous release's rate, neutral otherwise; the release's flag where
 * it arrived.
 */
export function ServerRateChart({
  points,
  releasedAt,
  version,
  previous,
}: {
  points: readonly ReleasePoint[];
  releasedAt: string;
  version: string;
  previous: { version: string; rate: number } | null;
}) {
  const tz = useTimeZone();
  const [ref, w] = useWidth();
  const H = 112;
  const n = points.length;
  const { from, to } = spanOf(points);
  const rates = points.map((p) => (p.requests > 0 ? p.server_errors / p.requests : 0));
  const top = rateTop(rates);
  const kinds = serverBarKinds(points, releasedAt, previous?.rate ?? null);
  const slot = n ? w / n : w;
  const last = [...points].reverse().find((p) => p.requests > 0);
  const now = last ? pct(last.server_errors / last.requests) : "–";
  const shown = new Set(kinds);
  const legend: { kind: BarKind; text: string }[] = [
    { kind: "before", text: "before" },
    { kind: "after", text: "after" },
    { kind: "above", text: previous ? `above ${previous.version}` : "above" },
  ];
  return (
    <figure className="rel-chart" aria-label={`5xx rate per bucket of ${version}, ${now} now`}>
      <figcaption className="rel-chart__head">
        <span className="rel-chart__title">5xx rate per {bucketWord(points)}</span>
        <span className="rel-chart__value">{now} now</span>
        <ul className="rel-chart__legend">
          {legend
            .filter((l) => shown.has(l.kind))
            .map((l) => (
              <li key={l.kind}>
                <span className={`rel-sw rel-bar-${l.kind}`} aria-hidden="true" />
                {l.text}
              </li>
            ))}
        </ul>
      </figcaption>
      <div className="rel-plot" ref={ref} style={{ height: H }}>
        <svg width="100%" height={H} viewBox={`0 0 ${w} ${H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <Grid w={w} h={H} />
          {points.map((p, i) => {
            const k = kinds[i];
            const h = k === "none" ? 0 : Math.max(2, (rates[i] / top) * (H - 2));
            return (
              <g key={p.ts}>
                {h ? <rect className={`rel-bar-${k}`} x={i * slot} y={H - h} width={Math.max(1, slot - GAP)} height={h} /> : null}
                <rect className="rel-bar-hit" x={i * slot} y={0} width={slot} height={H}>
                  <title>{`${formatWhen(p.ts, tz)}: ${p.requests > 0 ? `${pct(rates[i])} 5xx of ${formatCount(p.requests)} requests` : "no requests"}`}</title>
                </rect>
              </g>
            );
          })}
        </svg>
        <Markers markers={[{ id: "this", version, at: releasedAt }]} from={from} to={to} width={w} />
      </div>
      <Axis from={from} to={to} width={w} />
    </figure>
  );
}

/** A release's share of the app's requests per bucket (Figma RL2): its share dark, the rest light. */
export function ShareChart({ points, releasedAt, version, previousVersion }: { points: readonly ReleasePoint[]; releasedAt: string; version: string; previousVersion: string }) {
  const tz = useTimeZone();
  const [ref, w] = useWidth();
  const H = 80;
  const n = points.length;
  const { from, to } = spanOf(points);
  const slot = n ? w / n : w;
  const last = points[points.length - 1];
  return (
    <figure className="rel-chart" aria-label={`Share of requests served by ${version}: ${pct(last?.share ?? 0)} now`}>
      <figcaption className="rel-chart__head">
        <span className="rel-chart__title">Share of requests</span>
        <span className="rel-chart__value">
          {version} at {Math.round((last?.share ?? 0) * 100)}%
        </span>
        <ul className="rel-chart__legend">
          <li>
            <span className="rel-sw rel-bar-share" aria-hidden="true" />
            {version}
          </li>
          <li>
            <span className="rel-sw rel-bar-rest" aria-hidden="true" />
            {previousVersion || "other releases"}
          </li>
        </ul>
      </figcaption>
      <div className="rel-plot" ref={ref} style={{ height: H }}>
        <svg width="100%" height={H} viewBox={`0 0 ${w} ${H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
          {points.map((p, i) => {
            const share = Math.max(0, Math.min(1, p.share));
            const hs = share * H;
            return (
              <g key={p.ts}>
                <rect className="rel-bar-rest" x={i * slot} y={0} width={Math.max(1, slot - GAP)} height={H - hs} />
                {hs ? <rect className="rel-bar-share" x={i * slot} y={H - hs} width={Math.max(1, slot - GAP)} height={hs} /> : null}
                <rect className="rel-bar-hit" x={i * slot} y={0} width={slot} height={H}>
                  <title>{`${formatWhen(p.ts, tz)}: ${version} served ${pct(share)}`}</title>
                </rect>
              </g>
            );
          })}
        </svg>
        <Markers markers={[{ id: "this", version, at: releasedAt }]} from={from} to={to} width={w} />
      </div>
      <Axis from={from} to={to} width={w} />
    </figure>
  );
}

/** "minute", "5 minutes", "hour": what one bar of a release chart is. */
function bucketWord(points: readonly { ts: string }[]): string {
  const { step } = spanOf(points);
  const min = Math.round(step / 60_000);
  if (min <= 1) return "minute";
  if (min < 60) return `${min} minutes`;
  if (min === 60) return "hour";
  return `${Math.round(min / 60)} hours`;
}
