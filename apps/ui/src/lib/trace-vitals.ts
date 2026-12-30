// The page load under a browser trace (real user monitoring): when the page view began, and its web
// vitals as lines on the waterfall's time axis. Vitals count from navigation start, which comes
// before the trace's first span (the page's fetch), so the axis starts at the page view instead.
import type { TraceBrowser } from "./identity";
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
