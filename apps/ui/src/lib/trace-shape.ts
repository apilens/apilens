// The trace list's timeline cell: a trace's spans laid over its duration as one bar, each moment
// coloured by the service of the deepest span running then (the work actually being done), with
// the gaps where no span runs left empty. Reads `GET /traces/shapes`.
import type { TraceShapeSpan } from "./identity";

/** One piece of the bar: `[from, to)` as fractions of the trace, and the first span of the service doing the work then. */
export interface ShapeSegment {
  from: number;
  to: number;
  /** Null for a gap no stored span covers. */
  span: TraceShapeSpan | null;
}

/** Each span's depth under its trace's roots (a span whose parent is not stored counts as a root). */
function depths(spans: readonly TraceShapeSpan[]): Map<string, number> {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const out = new Map<string, number>();
  const depth = (s: TraceShapeSpan, seen: Set<string>): number => {
    const known = out.get(s.span_id);
    if (known !== undefined) return known;
    const parent = s.parent_id ? byId.get(s.parent_id) : undefined;
    // A cycle in bad data stops at the span seen twice.
    const d = parent && !seen.has(parent.span_id) ? depth(parent, seen.add(s.span_id)) + 1 : 0;
    out.set(s.span_id, d);
    return d;
  };
  for (const s of spans) depth(s, new Set());
  return out;
}

/**
 * The bar's segments over `[0, duration]` ms: between each two span edges, the deepest span running
 * (the later start on a tie), merged while one service does the work; empty stretches are gaps.
 */
export function shapeSegments(spans: readonly TraceShapeSpan[], durationMs: number): ShapeSegment[] {
  const total = Math.max(durationMs, ...spans.map((s) => s.start_ms + s.duration_ms), 0);
  if (total <= 0 || spans.length === 0) return [];
  const depth = depths(spans);
  const edges = [...new Set([0, total, ...spans.flatMap((s) => [s.start_ms, s.start_ms + s.duration_ms])])].filter((e) => e >= 0 && e <= total).sort((a, b) => a - b);
  const out: ShapeSegment[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const a = edges[i];
    const b = edges[i + 1];
    if (b <= a) continue;
    const mid = (a + b) / 2;
    let pick: TraceShapeSpan | null = null;
    for (const s of spans) {
      if (s.start_ms > mid || s.start_ms + s.duration_ms < mid) continue;
      if (!pick) pick = s;
      else {
        const ds = depth.get(s.span_id) ?? 0;
        const dp = depth.get(pick.span_id) ?? 0;
        if (ds > dp || (ds === dp && s.start_ms > pick.start_ms)) pick = s;
      }
    }
    // One stretch per service at a time: neighbouring spans of one service read as one piece.
    const last = out[out.length - 1];
    if (last && (last.span === null ? pick === null : pick !== null && last.span.service === pick.service)) last.to = b / total;
    else out.push({ from: a / total, to: b / total, span: pick });
  }
  return out;
}
