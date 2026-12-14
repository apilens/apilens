// The trace page's waterfall (ADR 0012): the spans of one trace as a tree of rows. Pure helpers, unit-tested in
// waterfall.test.ts: what a span is (its op and description), the tree with sibling autogroups and
// "No instrumentation" gaps, the rows it flattens to with their connector guides, a time scale that
// squeezes long idle stretches, the search, and where one span's time went.
import type { TraceLog, TraceSpan } from "./identity";

/** Five or more consecutive siblings with the same op and description fold into one group row. */
export const AUTOGROUP_MIN = 5;
/** A stretch between siblings longer than this with no span in it is a "No instrumentation" row. */
export const GAP_MIN_MS = 100;
/** An idle stretch longer than this share of the trace is squeezed on the time scale. */
export const COMPRESS_SHARE = 0.05;
/** The share of the track a squeezed stretch keeps. */
export const COMPRESSED_WIDTH = 0.03;

const attr = (s: Pick<TraceSpan, "attributes">, ...keys: string[]) => {
  for (const k of keys) {
    const v = s.attributes?.[k];
    if (v) return v;
  }
  return "";
};

const CACHE_SYSTEMS = new Set(["redis", "memcached", "valkey"]);

/**
 * A span's op, the first word of its row: `db`, `cache`, `queue`, `http.client`, `http.server`
 * or `function`. Read from the semantic attributes first, then the span kind.
 */
export function spanOp(s: Pick<TraceSpan, "kind" | "attributes">): string {
  const db = attr(s, "db.system", "db.system.name").toLowerCase();
  if (db) return CACHE_SYSTEMS.has(db) ? "cache" : "db";
  if (attr(s, "messaging.system")) return "queue";
  const kind = (s.kind || "").toLowerCase();
  const http = attr(s, "http.request.method", "http.method");
  if (http && kind !== "server" && (kind === "client" || attr(s, "url.full", "http.url"))) return "http.client";
  if (kind === "server") return "http.server";
  if (kind === "producer" || kind === "consumer") return "queue";
  if (kind === "client") return "http.client";
  return "function";
}

/** A span's description, the rest of its row: the statement, the URL, the destination, else its name. */
export function spanDescription(s: Pick<TraceSpan, "name" | "kind" | "attributes">): string {
  const statement = attr(s, "db.statement", "db.query.text");
  if (statement) return statement;
  const op = spanOp(s);
  if (op === "http.client") {
    const method = attr(s, "http.request.method", "http.method");
    const url = attr(s, "url.full", "http.url");
    if (url) return method ? `${method} ${url}` : url;
  }
  if (op === "queue") {
    const dest = attr(s, "messaging.destination.name", "messaging.destination");
    if (dest) return dest;
  }
  return s.name;
}

/** A span failed: its status is error, or it answered 5xx. */
export const spanFailed = (s: Pick<TraceSpan, "status" | "status_code">) => (s.status || "").toLowerCase() === "error" || s.status_code >= 500;

/** A span's exceptions: its `exception` events. */
export function spanExceptions(s: Pick<TraceSpan, "events">): { type: string; message: string; stacktrace: string }[] {
  return (s.events ?? [])
    .filter((e) => e.name === "exception")
    .map((e) => ({ type: e.attributes?.["exception.type"] ?? "", message: e.attributes?.["exception.message"] ?? "", stacktrace: e.attributes?.["exception.stacktrace"] ?? "" }));
}

const ms = (iso: string) => Date.parse(iso);

/** One node of the tree. Times are ms from the trace's start. */
export type WaterfallNode =
  | { kind: "span"; id: string; span: TraceSpan; start: number; end: number; op: string; description: string; failed: boolean; orphan: boolean; children: WaterfallNode[] }
  | { kind: "group"; id: string; op: string; description: string; start: number; end: number; failed: boolean; spans: WaterfallNode[] }
  | { kind: "gap"; id: string; start: number; end: number };

export interface WaterfallTree {
  /** The trace's start, epoch ms. */
  origin: number;
  /** The trace's length in ms: the earliest start to the latest end. */
  duration: number;
  roots: WaterfallNode[];
}

/**
 * The spans as a tree, children by start. A span whose parent is not in the trace is a root, marked
 * an orphan when it names one. With `autogroup`, runs of AUTOGROUP_MIN or more siblings with the
 * same op and description fold into a group; with `gaps`, an idle stretch of more than GAP_MIN_MS
 * between siblings becomes a gap node.
 */
export function buildTree(spans: readonly TraceSpan[], opts: { autogroup?: boolean; gaps?: boolean } = {}): WaterfallTree {
  // A span stored twice (a retried export) is drawn once.
  const seenIds = new Set<string>();
  const valid = spans.filter((s) => {
    if (!Number.isFinite(ms(s.start)) || seenIds.has(s.span_id)) return false;
    seenIds.add(s.span_id);
    return true;
  });
  if (!valid.length) return { origin: 0, duration: 0, roots: [] };
  const origin = Math.min(...valid.map((s) => ms(s.start)));
  const ids = new Set(valid.map((s) => s.span_id));
  const byParent = new Map<string, TraceSpan[]>();
  for (const s of valid) {
    const p = s.parent_span_id && s.parent_span_id !== s.span_id && ids.has(s.parent_span_id) ? s.parent_span_id : "";
    const list = byParent.get(p);
    if (list) list.push(s);
    else byParent.set(p, [s]);
  }
  let duration = 0;
  const seen = new Set<string>();
  const node = (s: TraceSpan): WaterfallNode => {
    seen.add(s.span_id);
    const start = ms(s.start) - origin;
    const end = start + Math.max(0, s.duration_ms);
    duration = Math.max(duration, end);
    const kids = (byParent.get(s.span_id) ?? []).filter((c) => !seen.has(c.span_id));
    return {
      kind: "span",
      id: s.span_id,
      span: s,
      start,
      end,
      op: spanOp(s),
      description: spanDescription(s),
      failed: spanFailed(s),
      orphan: Boolean(s.parent_span_id) && !ids.has(s.parent_span_id),
      children: arrange(sortByStart(kids).map(node), opts),
    };
  };
  // The roots are never folded: each is a request or job of its own.
  const roots = arrange(sortByStart(byParent.get("") ?? []).map(node), { gaps: opts.gaps });
  return { origin, duration, roots };
}

const sortByStart = (l: TraceSpan[]) => [...l].sort((a, b) => ms(a.start) - ms(b.start) || a.span_id.localeCompare(b.span_id));

/** Folds runs of like siblings into groups, then puts gap nodes between siblings. */
function arrange(nodes: WaterfallNode[], opts: { autogroup?: boolean; gaps?: boolean }): WaterfallNode[] {
  let out = nodes;
  if (opts.autogroup) {
    const grouped: WaterfallNode[] = [];
    let i = 0;
    while (i < out.length) {
      const a = out[i];
      let j = i + 1;
      if (a.kind === "span") {
        while (j < out.length) {
          const b = out[j];
          if (b.kind !== "span" || b.op !== a.op || b.description !== a.description) break;
          j++;
        }
      }
      if (a.kind === "span" && j - i >= AUTOGROUP_MIN) {
        const run = out.slice(i, j);
        grouped.push({
          kind: "group",
          id: `group:${a.id}`,
          op: a.op,
          description: a.description,
          start: Math.min(...run.map((n) => n.start)),
          end: Math.max(...run.map((n) => n.end)),
          failed: run.some((n) => n.kind === "span" && n.failed),
          spans: run,
        });
        i = j;
      } else {
        grouped.push(a);
        i++;
      }
    }
    out = grouped;
  }
  if (opts.gaps) {
    const withGaps: WaterfallNode[] = [];
    let reach = Number.NEGATIVE_INFINITY;
    for (const n of out) {
      if (Number.isFinite(reach) && n.start - reach > GAP_MIN_MS) withGaps.push({ kind: "gap", id: `gap:${n.id}`, start: reach, end: n.start });
      withGaps.push(n);
      reach = Math.max(reach, n.end);
    }
    out = withGaps;
  }
  return out;
}

/** How many spans a node holds under it (itself not counted). */
export function descendants(n: WaterfallNode): number {
  if (n.kind === "gap") return 0;
  const kids = n.kind === "span" ? n.children : n.spans;
  return kids.reduce((sum, c) => sum + (c.kind === "gap" ? 0 : 1 + descendants(c)), 0);
}

/** One row of the waterfall. `guides[d]` draws the vertical line at depth d (an ancestor with later siblings). */
export interface WaterfallRow {
  node: WaterfallNode;
  depth: number;
  guides: boolean[];
  last: boolean;
  /** The node can be expanded: a span with children or a group. */
  expandable: boolean;
  expanded: boolean;
  /** The count pill: spans under it (a span) or in it (a group). */
  count: number;
}

/**
 * The tree as rows, depth first. A span is open unless `toggled` names it; a group is closed
 * unless `toggled` names it. Rows under a closed node are left out.
 */
export function flatten(tree: WaterfallTree, toggled: ReadonlySet<string>): WaterfallRow[] {
  const rows: WaterfallRow[] = [];
  const walk = (nodes: WaterfallNode[], depth: number, guides: boolean[]) => {
    nodes.forEach((n, i) => {
      const last = i === nodes.length - 1;
      const kids = n.kind === "span" ? n.children : n.kind === "group" ? n.spans : [];
      const expandable = kids.length > 0;
      const expanded = expandable && (n.kind === "group" ? toggled.has(n.id) : !toggled.has(n.id));
      rows.push({ node: n, depth, guides, last, expandable, expanded, count: n.kind === "group" ? n.spans.length : descendants(n) });
      if (expanded) walk(kids, depth + 1, [...guides, !last]);
    });
  };
  walk(tree.roots, 0, []);
  return rows;
}

/** The ids to toggle so every ancestor of `id` is open (a span opened from `?span=` or a search). */
export function revealPath(tree: WaterfallTree, id: string, toggled: ReadonlySet<string>): Set<string> {
  const next = new Set(toggled);
  const find = (nodes: WaterfallNode[], path: WaterfallNode[]): WaterfallNode[] | null => {
    for (const n of nodes) {
      if (n.kind === "gap") continue;
      if (n.id === id) return path;
      const found = find(n.kind === "span" ? n.children : n.spans, [...path, n]);
      if (found) return found;
    }
    return null;
  };
  for (const a of find(tree.roots, []) ?? []) {
    if (a.kind === "group") next.add(a.id);
    else next.delete(a.id);
  }
  return next;
}

/** A piecewise time scale: `x(ms)` is the place on the track from 0 to 1. */
export interface TimeScale {
  x: (t: number) => number;
  /** The squeezed stretches: where they sit on the track and how long they were. */
  breaks: { from: number; to: number; skipped: number }[];
}

/**
 * The track's scale. With `compress`, every stretch with no span running that is longer than
 * COMPRESS_SHARE of the trace keeps only COMPRESSED_WIDTH of the track; the rest share what is left.
 */
export function timeScale(intervals: readonly { start: number; end: number }[], duration: number, compress: boolean): TimeScale {
  const total = Math.max(1, duration);
  const linear: TimeScale = { x: (t) => Math.min(1, Math.max(0, t / total)), breaks: [] };
  if (!compress || !intervals.length) return linear;
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const idle: { start: number; end: number }[] = [];
  let reach = 0;
  for (const iv of sorted) {
    if (iv.start - reach > total * COMPRESS_SHARE) idle.push({ start: reach, end: iv.start });
    reach = Math.max(reach, iv.end);
  }
  if (!idle.length) return linear;
  const squeezed = idle.reduce((n, g) => n + (g.end - g.start), 0);
  const kept = idle.length * COMPRESSED_WIDTH;
  if (kept >= 0.5) return linear;
  const perMs = (1 - kept) / (total - squeezed);
  const x = (t: number) => {
    let pos = 0;
    let at = 0;
    for (const g of idle) {
      if (t <= g.start) return Math.min(1, pos + (t - at) * perMs);
      pos += (g.start - at) * perMs;
      if (t < g.end) return pos + ((t - g.start) / (g.end - g.start)) * COMPRESSED_WIDTH;
      pos += COMPRESSED_WIDTH;
      at = g.end;
    }
    return Math.min(1, pos + (t - at) * perMs);
  };
  return { x, breaks: idle.map((g) => ({ from: x(g.start), to: x(g.end), skipped: g.end - g.start })) };
}

/** The busy stretches of a tree: every span's start and end. */
export function intervalsOf(tree: WaterfallTree): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const walk = (nodes: WaterfallNode[]) => {
    for (const n of nodes) {
      if (n.kind === "gap") continue;
      out.push({ start: n.start, end: n.end });
      walk(n.kind === "span" ? n.children : n.spans);
    }
  };
  walk(tree.roots);
  return out;
}

/** Ticks for the timeline header: 4 to 6 round steps from 0 to the duration. */
export function ticks(duration: number): number[] {
  if (duration <= 0) return [0];
  const raw = duration / 5;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let t = 0; t <= duration + 1e-9; t += step) out.push(Math.round(t * 1000) / 1000);
  return out;
}

/**
 * Whether a node matches the search. Words of the form `key:value` match an attribute (or `op`,
 * `service`, `status`, `span.op`, `id`) containing the value; other words match the op,
 * description, name or service. Every word has to match. A group matches when one of its spans does.
 */
export function matches(n: WaterfallNode, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || n.kind === "gap") return false;
  if (n.kind === "group") return n.spans.some((s) => matches(s, query));
  const s = n.span;
  const hay = [n.op, n.description, s.name, s.service_name].join("\n").toLowerCase();
  return words.every((w) => {
    const colon = w.indexOf(":");
    if (colon <= 0) return hay.includes(w);
    const key = w.slice(0, colon);
    const want = w.slice(colon + 1);
    const has = (v: string | undefined) => (v ?? "").toLowerCase().includes(want);
    switch (key) {
      case "op":
      case "span.op":
        return has(n.op);
      case "service":
        return has(s.service_name);
      case "status":
        return want === "error" ? n.failed : has(s.status) || has(String(s.status_code || ""));
      case "id":
      case "span.id":
        return has(s.span_id);
      default:
        return Object.entries(s.attributes ?? {}).some(([k, v]) => k.toLowerCase() === key && has(v));
    }
  });
}

/** One part of where a span's time went: its children by op, then its own code. */
export interface TimePart {
  label: string;
  ms: number;
  share: number;
  calls: number;
}

/**
 * Where a span's time went: the time its direct children cover, by op (their union, clipped to
 * the span), and the rest as its own code. Most first; own code always shows.
 */
export function timeBreakdown(n: Extract<WaterfallNode, { kind: "span" }>): TimePart[] {
  const total = Math.max(0, n.end - n.start);
  if (!total) return [];
  const kids = n.children.flatMap((c) => (c.kind === "group" ? c.spans : [c])).filter((c): c is Extract<WaterfallNode, { kind: "span" }> => c.kind === "span");
  const byOp = new Map<string, { start: number; end: number }[]>();
  for (const c of kids) {
    const iv = { start: Math.max(n.start, c.start), end: Math.min(n.end, c.end) };
    if (iv.end <= iv.start) continue;
    const l = byOp.get(c.op);
    if (l) l.push(iv);
    else byOp.set(c.op, [iv]);
  }
  const union = (l: { start: number; end: number }[]) => {
    let sum = 0;
    let reach = Number.NEGATIVE_INFINITY;
    for (const iv of [...l].sort((a, b) => a.start - b.start)) {
      const from = Math.max(iv.start, reach);
      if (iv.end > from) sum += iv.end - from;
      reach = Math.max(reach, iv.end);
    }
    return sum;
  };
  const parts: TimePart[] = [...byOp].map(([op, l]) => ({ label: op, ms: union(l), share: 0, calls: kids.filter((k) => k.op === op).length }));
  const covered = union([...byOp.values()].flat());
  parts.push({ label: "own code", ms: Math.max(0, total - covered), share: 0, calls: 0 });
  return parts.map((p) => ({ ...p, share: p.ms / total })).sort((a, b) => (a.label === "own code" ? 1 : 0) - (b.label === "own code" ? 1 : 0) || b.ms - a.ms);
}

/** The trace's numbers for the header: spans, failed spans, services and the logs at error level. */
export function traceStats(all: readonly TraceSpan[], logs: readonly TraceLog[]): { spans: number; errors: number; services: string[]; errorLogs: number } {
  const spans = [...new Map(all.map((s) => [s.span_id, s])).values()];
  return {
    spans: spans.length,
    errors: spans.filter(spanFailed).length,
    services: [...new Set(spans.map((s) => s.service_name).filter(Boolean))].sort(),
    errorLogs: logs.filter((l) => /^(error|critical|fatal)$/i.test(l.level)).length,
  };
}

/** The logs of one span, oldest first. */
export const spanLogs = (logs: readonly TraceLog[], spanId: string) => logs.filter((l) => l.span_id === spanId).sort((a, b) => ms(a.timestamp) - ms(b.timestamp));

/** A duration as the waterfall writes it: `840 µs`, `34 ms`, `1.04 s`. */
export function durationText(v: number): string {
  if (!Number.isFinite(v) || v < 0) return "–";
  if (v === 0) return "0";
  if (v < 1) return `${Math.round(v * 1000)} µs`;
  if (v < 1000) return `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} ms`;
  return `${(v / 1000).toFixed(v < 10_000 ? 2 : 1)} s`;
}
