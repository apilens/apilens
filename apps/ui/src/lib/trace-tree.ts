// The span tree of the trace page: how spans and logs nest, where each stands on the timeline, and
// which rows are drawn. Pure, unit-tested in trace-tree.test.ts. A trace can have 10,000 spans in
// one chain, so nothing here recurses.
import type { LightLog, LightSpan, LightTrace, TracePerformanceFinding } from "./identity";
import { levelTone } from "./request-detail";

/** The longest a span counts on the timeline, as in the backend's own totals. */
const DAY_MS = 86_400_000;
/** Kept free after the timeline for the duration beside the longest bar. */
export const BAR_ROOM = 69;
/** Up to this many spans, a trace starts with its rows open. */
const OPEN_ALL_SPANS = 500;
/** Above that, the levels that start open. */
const OPEN_LEVELS = 2;

export type GapReason = "start-not-stored" | "parent-not-stored" | "parent-not-shown";

interface NodeBase {
  key: string;
  /** Milliseconds since 1970, with a fraction. */
  at: number;
  parent: TreeNode | null;
  children: TreeNode[];
}
type SpanNode = NodeBase & { type: "span"; span: LightSpan };
type LogNode = NodeBase & { type: "log"; log: LightLog };
type GapNode = NodeBase & { type: "gap"; reason: GapReason };
export type TreeNode = SpanNode | LogNode | GapNode;

export interface TraceTree {
  /** The top level, by time. */
  roots: TreeNode[];
  spans: ReadonlyMap<string, SpanNode>;
  /** The timeline's first instant, as `instantMs` gives it, and its length. */
  startMs: number;
  totalMs: number;
  /** Whether a span failed or has an exception. */
  failures: boolean;
}

interface TreeRowBase {
  key: string;
  /** 0 at the top. */
  depth: number;
  /** Among its siblings, from 1. */
  position: number;
  siblings: number;
  /**
   * For each level above the row (the first MAX_TRAIL), whether that ancestor has siblings after it,
   * so the tree's line down that level goes on past this row.
   */
  trail: readonly boolean[];
}
export interface TreeSpanRow extends TreeRowBase {
  type: "span";
  span: LightSpan;
  /** From the start of the timeline. */
  offsetMs: number;
  /** Has child spans to open. */
  parent: boolean;
  /** How many child spans it holds, shown or not. */
  childSpans: number;
  open: boolean;
}
export interface TreeLogRow extends TreeRowBase {
  type: "log";
  log: LightLog;
  offsetMs: number;
}
/** The added row above spans whose parent is not loaded. */
export interface TreeGapRow extends TreeRowBase {
  type: "gap";
  reason: GapReason;
  open: boolean;
}
/** Repeated sibling spans (same name, service and kind, GROUP_MIN or more in a row) folded into one row. */
export interface TreeGroupRow extends TreeRowBase {
  type: "group";
  /** The spans it folds, by time. */
  spans: LightSpan[];
  /** Where the first starts, from the start of the timeline. */
  offsetMs: number;
  /** From the first one's start to the last one's end. */
  extentMs: number;
  /** Their durations added up. */
  sumMs: number;
  open: boolean;
}
export type TreeRow = TreeSpanRow | TreeLogRow | TreeGapRow | TreeGroupRow;

export interface TreeView {
  logs: boolean;
  failedOnly: boolean;
  /** Row keys. */
  open: ReadonlySet<string>;
  /** Span ids that Failed only may not hide. */
  keep: ReadonlySet<string>;
  /** Fold repeated sibling spans into one row (TreeGroupRow). */
  group?: boolean;
  /** Span ids whose group opens whatever `open` says (the linked span, search matches). */
  reveal?: ReadonlySet<string>;
}

const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** An RFC 3339 time in milliseconds, with its fraction: `Date.parse` drops the microseconds. */
export function instantMs(iso: string): number {
  const m = INSTANT.exec(iso);
  return m ? Date.parse(`${m[1]}${m[3]}`) + Number(`0${m[2] ?? ""}`) * 1000 : Date.parse(iso);
}

/** Whether a span failed, as the summary counts it. A status code alone does not make it one. */
export const isFailed = (s: Pick<LightSpan, "status">): boolean => s.status === "error";

/** The row key of a span. */
export const spanKey = (id: string): string => `span:${id}`;
const GAP_KEY = "gap";

const countedMs = (s: LightSpan) => Math.min(Math.max(0, s.duration_ms), DAY_MS);
const isSpan = (n: TreeNode): n is SpanNode => n.type === "span";
const byTime = (a: TreeNode, b: TreeNode) => a.at - b.at;

/** Every node, parents before their children. */
function walk(roots: readonly TreeNode[], visit: (n: TreeNode) => void): void {
  const stack = [...roots].reverse();
  for (let n = stack.pop(); n; n = stack.pop()) {
    visit(n);
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
}

/**
 * Nests the spans and logs of a trace. No span is lost: one whose parent is not loaded, or that is
 * its own ancestor, goes under one added row that says why. Siblings go by time, and keep the API's
 * order when they start together.
 */
export function buildTree(trace: Pick<LightTrace, "spans" | "logs" | "spans_truncated">): TraceTree {
  const spans = new Map<string, SpanNode>();
  for (const span of trace.spans) {
    if (!spans.has(span.span_id)) spans.set(span.span_id, { type: "span", key: spanKey(span.span_id), at: instantMs(span.start), parent: null, children: [], span });
  }

  const roots: TreeNode[] = [];
  const lost = new Set<SpanNode>();
  for (const n of spans.values()) {
    const parent = spans.get(n.span.parent_span_id);
    if (!n.span.parent_span_id) roots.push(n);
    else if (!parent) lost.add(n);
    else n.parent = parent;
  }
  // What no root and no lost span leads to hangs on a circle of parents: its members are taken out.
  const placed = new Set<TreeNode>([...roots, ...lost]);
  for (const n of spans.values()) {
    const path: SpanNode[] = [];
    let at: TreeNode | null = n;
    while (at && !placed.has(at)) {
      placed.add(at);
      path.push(at as SpanNode);
      at = at.parent;
    }
    const circle = at ? path.indexOf(at as SpanNode) : -1;
    if (circle >= 0) for (const member of path.slice(circle)) lost.add(member);
  }
  const hasRoot = roots.length > 0;
  if (lost.size > 0) {
    const gap: GapNode = { type: "gap", key: GAP_KEY, at: Number.POSITIVE_INFINITY, parent: null, children: [], reason: !hasRoot ? "start-not-stored" : trace.spans_truncated ? "parent-not-shown" : "parent-not-stored" };
    for (const n of lost) {
      n.parent = gap;
      gap.at = Math.min(gap.at, n.at);
    }
    roots.push(gap);
  }
  // In the API's order, which the sort below keeps for equal times.
  for (const n of spans.values()) n.parent?.children.push(n);

  const keys = new Set<string>();
  for (const log of trace.logs) {
    const parent = spans.get(log.span_id) ?? null;
    let key = `log:${log.id}`;
    for (let i = 2; keys.has(key); i++) key = `log:${log.id}:${i}`;
    keys.add(key);
    const n: LogNode = { type: "log", key, at: instantMs(log.timestamp), parent, children: [], log };
    (parent?.children ?? roots).push(n);
  }

  let startMs = Number.POSITIVE_INFINITY;
  let endMs = Number.NEGATIVE_INFINITY;
  let failures = false;
  roots.sort(byTime);
  walk(roots, (n) => {
    n.children.sort(byTime);
    if (n.type === "gap") return;
    startMs = Math.min(startMs, n.at);
    endMs = Math.max(endMs, n.at + (isSpan(n) ? countedMs(n.span) : 0));
    if (isSpan(n) ? isFailed(n.span) || n.span.has_exception : n.type === "log" && n.log.exception) failures = true;
  });
  if (!Number.isFinite(startMs)) startMs = endMs = 0;
  return { roots, spans, startMs, totalMs: endMs - startMs || 1, failures };
}

/** A span's or log's place on the timeline, each as a share of it from 0 to 1. */
export function placeOf(tree: Pick<TraceTree, "totalMs">, row: TreeSpanRow | TreeLogRow): { left: number; width: number } {
  return { left: row.offsetMs / tree.totalMs, width: row.type === "span" ? countedMs(row.span) / tree.totalMs : 0 };
}

// The timeline's scale --------------------------------------------------------------------------

const MAX_TICKS = 5;
const MIN_TICK_PX = 90;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const STEPS: readonly number[] = [
  ...[-3, -2, -1, 0, 1, 2, 3, 4].flatMap((power) => [1, 2, 5].map((n) => Number(`${n}e${power}`))),
  ...[1, 2, 5, 10, 15, 30].map((n) => n * MINUTE),
  ...[1, 2, 6, 12].map((n) => n * HOUR),
];
const UNITS: readonly (readonly [number, string])[] = [
  [DAY_MS, "d"],
  [HOUR, "h"],
  [MINUTE, "min"],
  [SECOND, "s"],
];

/** `0`, `500 ms`, `1.5 s`, `80 s`, `2 min`: the largest unit that needs at most one decimal. */
export function tickLabel(ms: number): string {
  if (ms === 0) return "0";
  const [size, unit] = UNITS.find(([size]) => ms >= size && Number.isInteger(Math.round((ms / size) * 1e6) / 1e5)) ?? [1, "ms"];
  return `${Number((ms / size).toPrecision(6))} ${unit}`;
}

/** The labels of a timeline of `totalMs` drawn `width` px wide: the smallest round step that leaves them room. */
export function ticks(totalMs: number, width: number): { ms: number; label: string }[] {
  if (width < MIN_TICK_PX) return [{ ms: 0, label: "0" }];
  const fits = (step: number) => Math.floor(totalMs / step) < MAX_TICKS && (step / totalMs) * width >= MIN_TICK_PX;
  const days = Math.max(Math.floor(totalMs / MAX_TICKS / DAY_MS) + 1, Math.ceil((MIN_TICK_PX * totalMs) / width / DAY_MS));
  const step = STEPS.find(fits) ?? days * DAY_MS;
  return Array.from({ length: Math.floor(totalMs / step) + 1 }, (_, i) => ({ ms: i * step, label: tickLabel(i * step) }));
}

// Open rows -------------------------------------------------------------------------------------

const childSpans = (n: TreeNode) => n.children.filter(isSpan);
const opens = (n: TreeNode) => n.type === "gap" || (n.type === "span" && n.children.some(isSpan));

/** The keys of every row that opens. */
export function allOpen(tree: Pick<TraceTree, "roots">): Set<string> {
  const out = new Set<string>();
  walk(tree.roots, (n) => {
    if (opens(n)) out.add(n.key);
  });
  return out;
}

/** The rows to open so that these spans show: all their parents. */
export function wayTo(tree: Pick<TraceTree, "spans">, spanIds: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const id of spanIds) {
    for (let n = tree.spans.get(id)?.parent; n && !out.has(n.key); n = n.parent) out.add(n.key);
  }
  return out;
}

/** The rows to open so that everything Failed only keeps shows. */
export function wayToFailures(tree: TraceTree, view: Pick<TreeView, "logs" | "keep">): Set<string> {
  const out = new Set<string>();
  walk(tree.roots, (n) => {
    if (keptByFilter(n, view)) for (let p = n.parent; p && !out.has(p.key); p = p.parent) if (opens(p)) out.add(p.key);
  });
  return out;
}

type Finding = Pick<TracePerformanceFinding, "span_id" | "parent_span_id" | "calls">;

/** Whether a span only holds the calls a finding already sums up, and none of them failed. */
function onlyRepeats(tree: TraceTree, n: TreeNode, findings: readonly Finding[]): boolean {
  if (!isSpan(n)) return false;
  const children = childSpans(n);
  return findings.some((f) => {
    const call = tree.spans.get(f.span_id);
    return f.calls > 1 && f.parent_span_id === n.span.span_id && call !== undefined && children.every((c) => c.span.name === call.span.name && !isFailed(c.span));
  });
}

/**
 * The rows that start open. A small trace opens in full, except where a finding already sums up all
 * of a span's calls. A large one opens its first levels and the way to what failed or was found.
 * The way to `selected`, the span of the URL, is always open.
 */
export function initialOpen(tree: TraceTree, findings: readonly Finding[], selected: string): Set<string> {
  const out = new Set<string>();
  const small = tree.spans.size <= OPEN_ALL_SPANS;
  if (small) {
    walk(tree.roots, (n) => {
      if (opens(n) && !onlyRepeats(tree, n, findings)) out.add(n.key);
    });
  } else {
    let level = tree.roots;
    for (let depth = 0; depth < OPEN_LEVELS; depth++) {
      for (const n of level) if (opens(n)) out.add(n.key);
      level = level.flatMap((n) => n.children);
    }
    const failed = [...tree.spans.values()].filter((n) => isFailed(n.span)).map((n) => n.span.span_id);
    for (const key of wayTo(tree, [...failed, ...findings.map((f) => f.span_id)])) out.add(key);
  }
  for (const key of wayTo(tree, [selected])) out.add(key);
  return out;
}

// Rows ------------------------------------------------------------------------------------------

function keptByFilter(n: TreeNode, view: Pick<TreeView, "logs" | "keep">): boolean {
  if (n.type === "log") return view.logs && (n.log.exception || levelTone(n.log.level) === "error");
  return n.type === "span" && (isFailed(n.span) || n.span.has_exception || view.keep.has(n.span.span_id));
}

/** The fewest repeated siblings that fold into one row. */
export const GROUP_MIN = 3;
/** The tree's lines are drawn for this many levels, as deep as rows are indented. */
export const MAX_TRAIL = 12;

/** The row key of a group: its first span's. */
export const groupKey = (firstSpanId: string): string => `group:${firstSpanId}`;

const groupable = (n: TreeNode): n is SpanNode => isSpan(n) && !isFailed(n.span) && !n.span.has_exception;
const sameRun = (a: SpanNode, b: SpanNode) => a.span.name === b.span.name && a.span.service_name === b.span.service_name && a.span.kind === b.span.kind && a.span.dep_kind === b.span.dep_kind;

type Item = { kind: "node"; n: TreeNode } | { kind: "group"; members: SpanNode[] };

/**
 * Siblings with each run of GROUP_MIN or more repeated spans (same name, service and kind, one after
 * another) as one group. A failed span or one with an exception is never folded away.
 */
export function groupSiblings(nodes: readonly TreeNode[]): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < nodes.length; ) {
    const n = nodes[i];
    let j = i + 1;
    if (groupable(n)) while (j < nodes.length && groupable(nodes[j]) && sameRun(n, nodes[j] as SpanNode)) j++;
    if (j - i >= GROUP_MIN) out.push({ kind: "group", members: nodes.slice(i, j) as SpanNode[] });
    else for (let k = i; k < j; k++) out.push({ kind: "node", n: nodes[k] });
    i = j;
  }
  return out;
}

/** The rows of `view`, top to bottom. */
export function visibleRows(tree: TraceTree, view: TreeView): TreeRow[] {
  let kept: Set<TreeNode> | null = null;
  if (view.failedOnly) {
    const found = new Set<TreeNode>();
    walk(tree.roots, (n) => {
      if (keptByFilter(n, view)) for (let p: TreeNode | null = n; p && !found.has(p); p = p.parent) found.add(p);
    });
    kept = found;
  }
  const shown = (nodes: readonly TreeNode[]) => nodes.filter((n) => (view.logs || n.type !== "log") && (!kept || kept.has(n)));
  const items = (nodes: readonly TreeNode[]): Item[] => (view.group ? groupSiblings(nodes) : nodes.map((n) => ({ kind: "node", n })));

  const out: TreeRow[] = [];
  const stack: { item: Item; depth: number; position: number; siblings: number; trail: readonly boolean[] }[] = [];
  const push = (list: readonly Item[], depth: number, trail: readonly boolean[]) => {
    for (let i = list.length - 1; i >= 0; i--) stack.push({ item: list[i], depth, position: i + 1, siblings: list.length, trail });
  };
  const below = (place: { depth: number; position: number; siblings: number; trail: readonly boolean[] }) =>
    place.depth < MAX_TRAIL ? [...place.trail, place.position < place.siblings] : place.trail;
  push(items(shown(tree.roots)), 0, []);
  for (let at = stack.pop(); at; at = stack.pop()) {
    const { item, ...place } = at;
    if (item.kind === "group") {
      const first = item.members[0];
      const key = groupKey(first.span.span_id);
      const ends = item.members.map((m) => m.at + countedMs(m.span));
      const open = view.open.has(key) || item.members.some((m) => view.reveal?.has(m.span.span_id) || view.keep.has(m.span.span_id));
      out.push({
        type: "group",
        key,
        ...place,
        spans: item.members.map((m) => m.span),
        offsetMs: first.at - tree.startMs,
        extentMs: Math.max(...ends) - first.at,
        sumMs: item.members.reduce((t, m) => t + countedMs(m.span), 0),
        open,
      });
      if (open) push(item.members.map((n) => ({ kind: "node", n })), place.depth + 1, below(place));
      continue;
    }
    const n = item.n;
    const base = { key: n.key, ...place };
    if (n.type === "log") {
      out.push({ type: "log", ...base, log: n.log, offsetMs: n.at - tree.startMs });
      continue;
    }
    const children = shown(n.children);
    const parent = children.some(isSpan);
    const open = parent && view.open.has(n.key);
    if (n.type === "gap") out.push({ type: "gap", ...base, reason: n.reason, open });
    else out.push({ type: "span", ...base, span: n.span, offsetMs: n.at - tree.startMs, parent, childSpans: n.children.filter(isSpan).length, open });
    // A span without child spans has nothing to open, so its logs always show.
    if (open || !parent) push(items(children), place.depth + 1, below(place));
  }
  return out;
}

// Zoom ------------------------------------------------------------------------------------------

/** The part of the timeline in view, in ms from its start. */
export interface TimeWindow {
  from: number;
  to: number;
}

/** The narrowest window a drag can zoom to, as a share of the whole timeline. */
const MIN_WINDOW_SHARE = 0.0005;

/** Where something starting `offsetMs` in and lasting `ms` is drawn in `view`, in px of a `width`-px timeline. */
export function placeIn(view: TimeWindow, width: number, offsetMs: number, ms: number): { left: number; width: number } {
  const span = Math.max(view.to - view.from, Number.EPSILON);
  return { left: ((offsetMs - view.from) / span) * width, width: (Math.max(0, ms) / span) * width };
}

/** The window a drag from `x0` to `x1` px selects in `view`, kept inside the timeline; null for a click. */
export function zoomWindow(view: TimeWindow, width: number, x0: number, x1: number, totalMs: number): TimeWindow | null {
  if (width <= 0 || Math.abs(x1 - x0) < 6) return null;
  const at = (x: number) => view.from + (Math.min(Math.max(x, 0), width) / width) * (view.to - view.from);
  let from = at(Math.min(x0, x1));
  let to = at(Math.max(x0, x1));
  const least = totalMs * MIN_WINDOW_SHARE;
  if (to - from < least) {
    const mid = (from + to) / 2;
    from = Math.max(0, mid - least / 2);
    to = Math.min(totalMs, from + least);
  }
  return { from, to };
}

/** The labels of a zoomed timeline: round steps inside `view`, each placed in px and named by its time from the trace's start. */
export function windowTicks(view: TimeWindow, width: number): { ms: number; x: number; label: string }[] {
  const span = view.to - view.from;
  const base = ticks(span, width);
  if (base.length < 2) return [{ ms: view.from, x: 0, label: tickLabel(view.from) }];
  const step = base[1].ms;
  const out: { ms: number; x: number; label: string }[] = [];
  for (let ms = Math.ceil(view.from / step) * step; ms <= view.to + step * 1e-9; ms += step) out.push({ ms, x: ((ms - view.from) / span) * width, label: tickLabel(ms) });
  return out;
}

// Search ----------------------------------------------------------------------------------------

/** The spans whose name or service holds `text`, any case, by time: what the page matches at once. */
export function matchSpans(tree: Pick<TraceTree, "spans">, text: string): string[] {
  const needle = text.trim().toLowerCase();
  if (!needle) return [];
  return [...tree.spans.values()]
    .filter((n) => n.span.name.toLowerCase().includes(needle) || n.span.service_name.toLowerCase().includes(needle))
    .sort(byTime)
    .map((n) => n.span.span_id);
}

/** Local and server matches as one list in time order, each span once; ids not in the tree are left out. */
export function mergeMatches(tree: Pick<TraceTree, "spans">, local: readonly string[], found: readonly string[]): string[] {
  const ids = new Set([...local, ...found].filter((id) => tree.spans.has(id)));
  return [...ids].sort((a, b) => (tree.spans.get(a)?.at ?? 0) - (tree.spans.get(b)?.at ?? 0));
}

/** The match after (or before) `at` among `count`, going round; -1 when there are none. */
export function stepMatch(at: number, count: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (at < 0) return dir === 1 ? 0 : count - 1;
  return (at + dir + count) % count;
}
