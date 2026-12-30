// The trace list's Timeline cell, built as Sentry's trace breakdown (explore/tables/tracesTable):
// one slice per service hop, from each service's entry span (the trace's root, a server or consumer
// span, or a span whose parent belongs to another service), positioned on a grid of `SLICES` steps
// over the trace's own start and end. Overlapping entry spans of one service merge into one slice,
// except the root; nested hops of another service lie on top of it. Reads `GET /traces/shapes`.
import type { TraceShapeSpan } from "./identity";

/** The grid the slices snap to (Sentry's BREAKDOWN_SLICES). */
export const SLICES = 40;

/** One slice of the bar: `[start, end)` in grid steps, and how long its service really ran (ms). */
export interface ShapeSlice {
  service: string;
  start: number;
  end: number;
  durationMs: number;
  root: boolean;
  /** A span of this hop failed (its entry span or one inside it of the same service). */
  error: boolean;
}

/** The spans a service's work begins with (the trace's roots and every hop into a service), each with whether a span of its hop failed. */
function entrySpans(spans: readonly TraceShapeSpan[]): (TraceShapeSpan & { root: boolean; failed: boolean })[] {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const isEntry = (s: TraceShapeSpan) => {
    const parent = s.parent_id ? byId.get(s.parent_id) : undefined;
    return !parent || s.kind === "server" || s.kind === "consumer" || parent.service !== s.service;
  };
  // Each failed span marks the hop it belongs to: its nearest entry span, itself included.
  const failedHops = new Set<string>();
  for (const s of spans) {
    if (!s.error) continue;
    let at: TraceShapeSpan | undefined = s;
    for (let guard = 0; at && !isEntry(at) && guard < 1000; guard++) at = at.parent_id ? byId.get(at.parent_id) : undefined;
    if (at) failedHops.add(at.span_id);
  }
  return spans.flatMap((s) => (isEntry(s) ? [{ ...s, root: !(s.parent_id && byId.get(s.parent_id)), failed: failedHops.has(s.span_id) }] : []));
}

/** The length of the union of `ranges` (ms). */
function covered(ranges: [number, number][]): number {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let at = -Infinity;
  for (const [a, b] of sorted) {
    const from = Math.max(a, at);
    if (b > from) total += b - from;
    at = Math.max(at, b);
  }
  return total;
}

/** The trace's breakdown: slices in drawing order (earlier first, so later hops lie on top). */
export function shapeSlices(spans: readonly TraceShapeSpan[], durationMs: number, slices = SLICES): ShapeSlice[] {
  const total = Math.max(durationMs, ...spans.map((s) => s.start_ms + s.duration_ms), 0);
  const step = (ms: number) => Math.min(slices, Math.max(0, Math.round((ms * slices) / (total || 1))));
  const rows = entrySpans(spans)
    .map((s) => {
      const from = Math.max(0, s.start_ms);
      const to = Math.min(total, s.start_ms + s.duration_ms);
      const start = total > 0 ? step(from) : 0;
      const end = total > 0 ? Math.min(slices, Math.max(start + 1, step(to))) : slices;
      return { s, from, to, start, end };
    })
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.from - b.from || b.end - a.end || b.to - a.to);

  type Open = ShapeSlice & { to: number; parts: [number, number][] };
  const out: Open[] = [];
  let stack: Open[] = [];
  for (const r of rows) {
    stack = stack.filter((o) => o.to >= r.from);
    const into = [...stack].reverse().find((o) => !o.root && !r.s.root && o.service === r.s.service && o.to >= r.from);
    if (into) {
      into.end = Math.max(into.end, r.end);
      into.to = Math.max(into.to, r.to);
      into.parts.push([r.from, r.to]);
      into.error ||= r.s.failed;
      continue;
    }
    const slice: Open = { service: r.s.service, start: r.start, end: r.end, durationMs: 0, root: r.s.root, error: r.s.failed, to: r.to, parts: [[r.from, r.to]] };
    out.push(slice);
    stack.push(slice);
  }
  return out.map(({ service, start, end, root, error, parts }) => {
    const ms = covered(parts);
    return { service, start, end, root, error, durationMs: ms > 0 ? ms : 0 };
  });
}
