// The page load under a browser trace (real user monitoring): when the page view began, and its web
// vitals as lines on the waterfall's time axis. Vitals count from navigation start, which comes
// before the trace's first span (the page's fetch), so the axis starts at the page view instead.
import type { LightSpan, TraceBrowser } from "./identity";
import type { TraceTree } from "./trace-tree";
import { type VitalName, type VitalRating, vitalRating, vitalValue } from "./trace-header";

/** The vitals that happen at a moment of the load; INP and CLS are not moments, so they draw no line. */
const TIMED: readonly VitalName[] = ["TTFB", "FCP", "LCP"];

export interface VitalMark {
  name: VitalName;
  /** Where it sits, in ms from the axis' origin. */
  ms: number;
  value: number;
  rating: VitalRating;
  /** "LCP 228 ms · good". */
  label: string;
}

export interface PageLoad {
  /** The axis' origin (ms since epoch): navigation start, or the trace's start if that came first. */
  originMs: number;
  /** Navigation start, in ms from the origin. */
  startMs: number;
  /** The axis' end (ms since epoch), late enough for every line. */
  endMs: number;
  path: string;
  marks: VitalMark[];
}

const RATING_WORDS: Record<VitalRating, string> = { good: "good", fair: "needs improvement", poor: "poor" };

/** The page load of a trace's linked browser view; null without one, or without its start. */
export function pageLoad(browser: TraceBrowser | null | undefined, tree: Pick<TraceTree, "startMs" | "totalMs">): PageLoad | null {
  const nav = browser?.view_start ? Date.parse(browser.view_start) : Number.NaN;
  if (!browser || !Number.isFinite(nav)) return null;
  const originMs = Math.min(nav, tree.startMs);
  const marks = TIMED.flatMap((name): VitalMark[] => {
    const v = browser.vitals.find((x) => x.name === name);
    if (!v || !(v.value >= 0)) return [];
    const rating = vitalRating(name, v.value);
    return [{ name, ms: nav + v.value - originMs, value: v.value, rating, label: `${name} ${vitalValue(name, v.value)} · ${RATING_WORDS[rating]}` }];
  });
  const endMs = Math.max(tree.startMs + tree.totalMs, ...marks.map((m) => originMs + m.ms));
  return { originMs, startMs: nav - originMs, endMs, path: browser.view_path, marks };
}

/** The tree on the page load's axis: same spans, measured from the load's origin to its end. */
export function onPageAxis<T extends Pick<TraceTree, "startMs" | "totalMs">>(tree: T, load: PageLoad | null): T {
  if (!load) return tree;
  return { ...tree, startMs: load.originMs, totalMs: Math.max(1, load.endMs - load.originMs) };
}

// The browser call as the trace's root --------------------------------------------------------------

/** The service name of the browser call's row: it is the page, not a server. */
export const BROWSER_SERVICE = "browser";

/** Whether a span is the browser call put at the top of a browser trace (it has no stored details). */
export const isBrowserCall = (s: Pick<LightSpan, "service_name" | "parent_span_id">) => s.service_name === BROWSER_SERVICE && s.parent_span_id === "";

/**
 * The browser's fetch or XHR call as a span, when it is the parent the server's spans point to and
 * that parent was not stored (it never is: the browser recorded it); null otherwise.
 */
export function browserRootSpan(browser: TraceBrowser | null | undefined, spans: readonly Pick<LightSpan, "span_id" | "parent_span_id">[]): LightSpan | null {
  const call = browser?.call;
  if (!call?.span_id) return null;
  if (spans.some((s) => s.span_id === call.span_id) || !spans.some((s) => s.parent_span_id === call.span_id)) return null;
  const failed = call.status_code === 0 || call.status_code >= 500;
  return {
    span_id: call.span_id,
    parent_span_id: "",
    name: `${call.method.toUpperCase() || "GET"} ${call.url_path || "/"}`,
    kind: "client",
    service_name: BROWSER_SERVICE,
    start: call.start,
    duration_ms: call.duration_ms,
    status: failed ? "error" : "ok",
    status_code: call.status_code,
    dep_kind: "http",
    has_exception: false,
  };
}

/** The trace with its browser call on top, and whether it was added (so a missing root is not reported). */
export function withBrowserRoot<T extends { spans: LightSpan[] }>(trace: T, browser: TraceBrowser | null | undefined): { trace: T; rooted: boolean } {
  const root = browserRootSpan(browser, trace.spans);
  return root ? { trace: { ...trace, spans: [root, ...trace.spans] }, rooted: true } : { trace, rooted: false };
}

// The vitals' badges ---------------------------------------------------------------------------------

/** What each line means, in plain words, for its badge's tooltip. */
export const VITAL_MEANING: Record<"TTFB" | "FCP" | "LCP" | "INP" | "CLS", string> = {
  TTFB: "time until the server's first byte arrived",
  FCP: "when anything first appeared on the page",
  LCP: "when the biggest thing on the page finished showing",
  INP: "how long the page took to react to a click or key press",
  CLS: "how much the page jumped around while it loaded (0 is steady)",
};

/** A badge's tooltip: "LCP · 45 ms · good — when the biggest thing on the page finished showing". */
export function vitalTip(m: Pick<VitalMark, "name" | "value" | "rating">): string {
  const meaning = VITAL_MEANING[m.name as keyof typeof VITAL_MEANING];
  return `${m.name} · ${vitalValue(m.name, m.value)} · ${RATING_WORDS[m.rating]}${meaning ? ` — ${meaning}` : ""}`;
}

/** One badge on the lane: the marks it stands for (several when they fall close together) and where it sits (px). */
export interface VitalBadge {
  x: number;
  marks: VitalMark[];
  /** The worst rating among its marks, which colours it. */
  rating: VitalRating;
}

const RANK: Record<VitalRating, number> = { good: 0, fair: 1, poor: 2 };

/**
 * The badges for marks placed at `x` px, left to right: marks closer than `minGap` px share one badge
 * ("TTFB · FCP"), sitting on the first of them, so no two badges overlap.
 */
export function vitalBadges(placed: readonly { mark: VitalMark; x: number }[], minGap = 52): VitalBadge[] {
  const out: VitalBadge[] = [];
  for (const p of [...placed].sort((a, b) => a.x - b.x)) {
    const last = out[out.length - 1];
    const lastX = last ? last.x + (last.marks.length - 1) * minGap : Number.NEGATIVE_INFINITY;
    if (last && p.x - lastX < minGap) {
      last.marks.push(p.mark);
      if (RANK[p.mark.rating] > RANK[last.rating]) last.rating = p.mark.rating;
    } else out.push({ x: p.x, marks: [p.mark], rating: p.mark.rating });
  }
  return out;
}
