// Logs (ADR 0025): the application logs of a window, newest first. Pure helpers (URL state, the
// API parameters, level labels), unit-tested in logs.test.ts.
import type { LogLevel, LogRow, LogTimeline, LogsFilter, QueryRange } from "./identity";
import { projectHref } from "./routes";

type Raw = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** The ranges the logs API takes; logs are many, so the list opens on the last hour. */
export const LOG_RANGES = ["1h", "6h", "24h", "7d"] as const satisfies readonly QueryRange[];
export const DEFAULT_LOG_RANGE: QueryRange = "1h";
export const LOG_RANGE_LABEL: Record<QueryRange, string> = { "1h": "hour", "6h": "6 hours", "24h": "24 hours", "7d": "7 days" };

/** The levels, lowest first, as the threshold picker offers them. */
export const LOG_LEVELS = ["trace", "debug", "info", "warning", "error", "critical"] as const;
export type LogLevelKey = (typeof LOG_LEVELS)[number];

/** The longest text search the API takes. */
export const LOG_SEARCH_MAX = 512;

/** The most conditions the API takes on one read. */
export const MAX_LOG_FILTERS = 50;

/** The list's URL state: range, environment, a text search, a lowest level, conditions and the page. */
export interface LogsQuery {
  range: QueryRange;
  env: string;
  /** Text in the message, the template or an attribute value, ignoring case. */
  q: string;
  /** The lowest level listed; empty lists every level. */
  level: LogLevelKey | "";
  /** `next_cursor` of the page before; empty is the newest page. */
  cursor: string;
  /** `field:op:value` conditions as `GET /logs` takes them (logger:eq:orders, attr.tenant:neq:acme). */
  filters: string[];
  /** Attribute keys shown as extra columns. */
  cols: string[];
  /** The log open in the drawer; empty when none. */
  log: string;
  /** A narrower window inside the range (RFC 3339): "logs around this time". Empty when unset. */
  from: string;
  to: string;
  /** Logs pinned above the list, by id. */
  pins: string[];
  /** Live: the list reads the newest logs again every few seconds. */
  live: boolean;
  /** Which view: the logs themselves, or their patterns. */
  tab: "logs" | "patterns";
  /** The sidebar field opened to its longer list; empty when none. */
  more: string;
  /** Text the opened field's values must contain. */
  fsearch: string;
  /** The attribute keys the sidebar shows (attr.<key>); empty: the most seen. */
  facets: string[];
}

/** The most logs pinned at once. */
export const MAX_LOG_PINS = 5;

/** The most attribute columns the list shows. */
export const MAX_LOG_COLUMNS = 8;

const NO_QUERY: LogsQuery = { range: DEFAULT_LOG_RANGE, env: "", q: "", level: "", cursor: "", filters: [], cols: [], log: "", from: "", to: "", pins: [], live: false, tab: "logs", more: "", fsearch: "", facets: [] };

/** An instant as the URL keeps it: RFC 3339 that parses, else empty. */
function instant(v: string): string {
  if (!v || v.length > 40 || Number.isNaN(Date.parse(v))) return "";
  return new Date(Date.parse(v)).toISOString();
}

/** The parts of the state that change which logs are listed: changing one starts from the newest page. */
const LISTING: (keyof LogsQuery)[] = ["range", "env", "q", "level", "filters", "from", "to"];

const ATTR_KEY = /^[^\s]{1,64}$/;
const SIDEBAR_FIELD_RE = /^(level|logger|endpoint|status|consumer|release|template|attr\.[^\s]{1,64})$/;
const LOG_ID = /^[A-Za-z0-9_-]{1,256}$/;

const all = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** A condition is `field:op:value` with a known operator and a value; anything else is dropped. */
const FILTER_SHAPE = /^[A-Za-z0-9_.\-\[\]]{1,128}:(eq|neq|contains|ncontains|gt|lt|between|gte|exists):.{1,1024}$/s;

export function parseLogsQuery(raw: Raw): LogsQuery {
  const range = one(raw.range);
  const level = one(raw.level).toLowerCase();
  return {
    range: (LOG_RANGES as readonly string[]).includes(range) ? (range as QueryRange) : DEFAULT_LOG_RANGE,
    env: one(raw.env).slice(0, 64),
    q: [...one(raw.q).trim()].slice(0, LOG_SEARCH_MAX).join("").trim(),
    level: (LOG_LEVELS as readonly string[]).includes(level) ? (level as LogLevelKey) : "",
    cursor: one(raw.cursor).slice(0, 256),
    filters: [...new Set(all(raw.filter).filter((f) => FILTER_SHAPE.test(f)))].slice(0, MAX_LOG_FILTERS),
    cols: [...new Set(all(raw.col).filter((c) => ATTR_KEY.test(c)))].slice(0, MAX_LOG_COLUMNS),
    log: LOG_ID.test(one(raw.log)) ? one(raw.log) : "",
    from: instant(one(raw.from)),
    to: instant(one(raw.to)),
    pins: [...new Set(all(raw.pin).filter((p) => LOG_ID.test(p)))].slice(0, MAX_LOG_PINS),
    live: one(raw.live) === "1",
    tab: one(raw.tab) === "patterns" ? "patterns" : "logs",
    more: SIDEBAR_FIELD_RE.test(one(raw.more)) ? one(raw.more) : "",
    fsearch: [...one(raw.fsearch).trim()].slice(0, 256).join(""),
    facets: [...new Set(all(raw.facet).filter((f) => f.startsWith("attr.") && SIDEBAR_FIELD_RE.test(f)))].slice(0, MAX_SIDEBAR_ATTRS),
  };
}

/** Whether `q` narrows the list beyond the range and environment. */
export const logsSearched = (q: LogsQuery): boolean => q.q !== "" || q.level !== "" || q.filters.length > 0 || q.from !== "" || q.to !== "";

/** `q` as `GET /logs` takes it. */
export function logsParams(q: LogsQuery): LogsFilter & { cursor?: string; attr?: string[] } {
  return {
    ...(q.cols.length ? { attr: q.cols } : {}),
    range: q.range,
    ...(q.from ? { from: q.from } : {}),
    ...(q.to ? { to: q.to } : {}),
    ...(q.env ? { env: q.env } : {}),
    ...(q.q ? { q: q.q } : {}),
    ...(q.level || q.filters.length ? { filter: [...(q.level ? [`level:gte:${q.level}`] : []), ...q.filters] } : {}),
    ...(q.cursor ? { cursor: q.cursor } : {}),
  };
}

/** The list's URL state as query pairs, defaults left out: also the hidden fields of its search form. */
export function logsUrlParams(q: LogsQuery): [string, string][] {
  const p: [string, string][] = [];
  if (q.range !== DEFAULT_LOG_RANGE) p.push(["range", q.range]);
  if (q.env) p.push(["env", q.env]);
  if (q.q) p.push(["q", q.q]);
  if (q.level) p.push(["level", q.level]);
  for (const f of q.filters) p.push(["filter", f]);
  for (const c of q.cols) p.push(["col", c]);
  if (q.from) p.push(["from", q.from]);
  if (q.to) p.push(["to", q.to]);
  for (const id of q.pins) p.push(["pin", id]);
  if (q.live) p.push(["live", "1"]);
  if (q.tab !== "logs") p.push(["tab", q.tab]);
  for (const f of q.facets) p.push(["facet", f]);
  if (q.more) p.push(["more", q.more]);
  if (q.more && q.fsearch) p.push(["fsearch", q.fsearch]);
  if (q.cursor) p.push(["cursor", q.cursor]);
  if (q.log) p.push(["log", q.log]);
  return p;
}

/**
 * The Logs list with `change` applied to `q`. Any change but the page itself starts again from the
 * newest page, since a cursor belongs to the filter it was read under.
 */
export function logsHref(project: string, q: Partial<LogsQuery> = {}, change: Partial<LogsQuery> = {}): string {
  const next = { ...NO_QUERY, ...q, ...change };
  if (!("cursor" in change) && LISTING.some((k) => k in change)) next.cursor = "";
  const s = new URLSearchParams(logsUrlParams(next)).toString();
  return `${projectHref(project, "logs")}${s ? `?${s}` : ""}`;
}

/** The label of a stored level: the word people read in a log line. */
export const LEVEL_LABEL: Record<LogLevel, string> = {
  TRACE: "trace",
  DEBUG: "debug",
  INFO: "info",
  WARNING: "warn",
  ERROR: "error",
  CRITICAL: "critical",
};

/** The level as a lower-case key, for the row's colour class; unknown levels read as info. */
export function levelKey(level: string): LogLevelKey {
  const k = level.toLowerCase();
  return (LOG_LEVELS as readonly string[]).includes(k) ? (k as LogLevelKey) : "info";
}

/** The request a log was written in, as one line ("POST /orders/{id} · 402"); empty outside a request. */
export function logEndpoint(l: Pick<LogRow, "endpoint_method" | "endpoint_path" | "status_code">): string {
  if (!l.endpoint_path) return "";
  const route = l.endpoint_method ? `${l.endpoint_method} ${l.endpoint_path}` : l.endpoint_path;
  return l.status_code ? `${route} · ${l.status_code}` : route;
}

/** One condition read back: field, operator and value (the value may hold colons). */
export interface LogFilter {
  field: string;
  op: string;
  value: string;
}

export function parseLogFilter(raw: string): LogFilter | null {
  const a = raw.indexOf(":");
  const b = a < 0 ? -1 : raw.indexOf(":", a + 1);
  if (a <= 0 || b < 0) return null;
  return { field: raw.slice(0, a), op: raw.slice(a + 1, b), value: raw.slice(b + 1) };
}

const OP_WORDS: Record<string, string> = {
  eq: "=",
  neq: "≠",
  contains: "contains",
  ncontains: "does not contain",
  gt: "≥",
  lt: "≤",
  gte: "≥",
  between: "between",
};

/** How a condition reads in its pill: `logger = orders`, `tenant ≠ acme`, `has gateway`. */
export function filterWords(raw: string): string {
  const f = parseLogFilter(raw);
  if (!f) return raw;
  const field = f.field.startsWith("attr.") ? f.field.slice(5) : f.field;
  if (f.op === "exists") return f.value === "false" ? `no ${field}` : `has ${field}`;
  return `${field} ${OP_WORDS[f.op] ?? f.op} ${f.value}`;
}

/**
 * The conditions with `raw` added. "Show only" and "exclude" of the same value replace each
 * other, so a value is never both required and excluded.
 */
export function withFilter(filters: readonly string[], raw: string): string[] {
  const f = parseLogFilter(raw);
  if (!f) return [...filters];
  const opposite = { eq: "neq", neq: "eq", contains: "ncontains", ncontains: "contains" }[f.op];
  const drop = opposite ? `${f.field}:${opposite}:${f.value}` : "";
  return [...filters.filter((x) => x !== drop && x !== raw), raw].slice(0, MAX_LOG_FILTERS);
}

/** The conditions without `raw`. */
export const withoutFilter = (filters: readonly string[], raw: string): string[] => filters.filter((x) => x !== raw);

/**
 * `text` cut around every case-insensitive match of `term`, for highlighting: the pieces in order,
 * matches flagged. No term, or no match, is one piece.
 */
export function matchPieces(text: string, term: string): { text: string; match: boolean }[] {
  const t = term.trim().toLowerCase();
  if (!t) return [{ text, match: false }];
  const lower = text.toLowerCase();
  const out: { text: string; match: boolean }[] = [];
  let at = 0;
  for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + t.length)) {
    if (i > at) out.push({ text: text.slice(at, i), match: false });
    out.push({ text: text.slice(i, i + t.length), match: true });
    at = i + t.length;
  }
  if (at < text.length) out.push({ text: text.slice(at), match: false });
  return out.length ? out : [{ text, match: false }];
}

/** Where the Logs drawer reads one log (the route handler in front of `GET /logs/{id}`). */
export const logDetailPath = (project: string, id: string): string => `/api/projects/${encodeURIComponent(project)}/logs/${encodeURIComponent(id)}`;

/** One branch of the attribute tree: a dotted key's segment, its value when it is a leaf, and what nests under it. */
export interface AttrNode {
  name: string;
  /** The full key, for filters; set on leaves. */
  key?: string;
  value?: string;
  children: AttrNode[];
}

/**
 * Attributes as a tree: `message.parameter.0` nests under `message` › `parameter`. Siblings are in
 * key order. A key that is both a leaf and a branch (`a` and `a.b`) keeps its value on the branch.
 */
export function attrTree(attrs: Readonly<Record<string, string>>): AttrNode[] {
  const root: AttrNode = { name: "", children: [] };
  for (const key of Object.keys(attrs).sort()) {
    let at = root;
    for (const part of key.split(".")) {
      let next = at.children.find((c) => c.name === part);
      if (!next) {
        next = { name: part, children: [] };
        at.children.push(next);
      }
      at = next;
    }
    at.key = key;
    at.value = attrs[key];
  }
  return root.children;
}

/** The smallest range that still reaches back to `at`. */
export function rangeReaching(at: string, now = Date.now()): QueryRange {
  const age = now - Date.parse(at);
  if (age < 55 * 60_000) return "1h";
  if (age < 5.9 * 3_600_000) return "6h";
  if (age < 23.9 * 3_600_000) return "24h";
  return "7d";
}

/** How long either side of a log "around this time" reaches. */
export const TIME_CONTEXT_MS = 60_000;

/**
 * Logs around a log's time: every log of the minute before and after it, whatever the filters,
 * with that log still open and pinned on top.
 */
export function timeContextHref(project: string, q: LogsQuery, log: { id: string; timestamp: string }, now = Date.now()): string {
  const t = Date.parse(log.timestamp);
  return logsHref(project, q, {
    range: rangeReaching(log.timestamp, now),
    from: new Date(t - TIME_CONTEXT_MS).toISOString(),
    to: new Date(Math.min(now, t + TIME_CONTEXT_MS)).toISOString(),
    q: "",
    level: "",
    filters: [],
    log: log.id,
    pins: togglePin(q.pins.filter((p) => p !== log.id), log.id),
  });
}

/** Every log of a log's trace, that log open and pinned on top. */
export function traceContextHref(project: string, q: LogsQuery, log: { id: string; timestamp: string; trace_id: string }, now = Date.now()): string {
  return logsHref(project, q, {
    range: rangeReaching(log.timestamp, now) === "1h" ? "1h" : "7d",
    from: "",
    to: "",
    q: "",
    level: "",
    filters: [`trace_id:eq:${log.trace_id}`],
    log: log.id,
    pins: togglePin(q.pins.filter((p) => p !== log.id), log.id),
  });
}

/** The pins with `id` added (at most MAX_LOG_PINS, oldest dropped) or, when pinned, removed. */
export function togglePin(pins: readonly string[], id: string): string[] {
  return pins.includes(id) ? pins.filter((p) => p !== id) : [...pins, id].slice(-MAX_LOG_PINS);
}

/** The levels of a histogram bar, bottom up: the loudest first, where the eye starts. */
export const HISTOGRAM_LEVELS = ["critical", "error", "warning", "info", "debug", "trace"] as const;
export type HistogramLevel = (typeof HISTOGRAM_LEVELS)[number];

/** One histogram bar: its window and its logs per level. */
export interface HistogramBar {
  from: string;
  to: string;
  total: number;
  counts: Record<HistogramLevel, number>;
}

/** The timeline's buckets as bars, each with the window a click zooms to. */
export function histogramBars(t: LogTimeline): HistogramBar[] {
  const end = Date.parse(t.to);
  return (t.buckets ?? []).map((b) => {
    const start = Date.parse(b.ts);
    return {
      from: new Date(start).toISOString(),
      to: new Date(Math.min(end, start + t.bucket_seconds * 1000)).toISOString(),
      total: b.total,
      counts: { critical: b.critical, error: b.error, warning: b.warning, info: b.info, debug: b.debug, trace: b.trace },
    };
  });
}

/** The read of `q` without what narrows it inside the window: the count the matches are out of. */
export function unfiltered(q: LogsQuery): LogsQuery {
  return { ...q, q: "", level: "", filters: [] };
}

/** The fields the sidebar always counts, in its order, with their names. */
export const SIDEBAR_FIELDS = [
  { field: "level", label: "Level" },
  { field: "logger", label: "Logger" },
  { field: "endpoint", label: "Request" },
  { field: "status", label: "Status" },
  { field: "consumer", label: "Consumer" },
] as const;

/** How many attribute keys the sidebar adds after them when none are chosen, the most seen first. */
export const SIDEBAR_ATTRS = 5;
/** The most attribute keys the sidebar shows. */
export const MAX_SIDEBAR_ATTRS = 12;
/** How many attribute keys the field picker offers. */
export const SIDEBAR_KEYS = 50;

/** Values a sidebar field lists; an opened field ("Show more") lists more. */
export const SIDEBAR_VALUES = 6;
export const SIDEBAR_MORE_VALUES = 50;

/** The fields a sidebar value search narrows (the API searches these; level, status and app are short lists). */
export const SEARCHABLE_FIELDS = new Set(["logger", "endpoint", "consumer", "release", "template"]);
export const isSearchable = (field: string): boolean => SEARCHABLE_FIELDS.has(field) || field.startsWith("attr.");

/** The condition a sidebar value ticks: show only logs with it (values of one field are alternatives). */
export function facetCondition(field: string, value: string): string {
  // Level values are stored upper-case and taken in any case.
  return `${field}:eq:${field === "level" ? value.toLowerCase() : value}`;
}

/** How often Live reads the newest logs. */
export const LIVE_POLL_MS = 5_000;
/** How long Live runs before it stops itself. */
export const LIVE_MAX_MS = 10 * 60_000;
/** Above this many logs a second, Live stops: the list would scroll faster than it can be read. */
export const LIVE_MAX_RATE = 100;

/** The most lines the live console keeps; older ones drop off the top. */
export const LIVE_CONSOLE_MAX = 1000;

/**
 * The live console's lines after a read: what it held, plus the logs of the read it did not have,
 * oldest first so the newest is at the bottom, keeping the last `max`. `added` counts the new ones.
 */
export function mergeLive<T extends { id: string; timestamp: string }>(held: readonly T[], read: readonly T[], max = LIVE_CONSOLE_MAX): { lines: T[]; added: number } {
  const seen = new Set(held.map((l) => l.id));
  const fresh = read.filter((l) => !seen.has(l.id)).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { lines: [...held, ...fresh].slice(-max), added: fresh.length };
}

/** Why Live cannot run on `q`; empty when it can. */
export function liveBlocked(q: LogsQuery): string {
  if (q.tab === "patterns") return "Live follows the list of logs: open the Logs tab to turn it on.";
  if (q.cursor) return "Live shows the newest logs: go back to the newest page to turn it on.";
  if (q.from || q.to) return "Live needs a range that ends now: go back to the whole range to turn it on.";
  return "";
}

/** Logs a second in the newest full bucket of a timeline, for Live's rate limit. */
export function newestRate(t: LogTimeline | null): number {
  const b = t?.buckets ?? [];
  const full = b.length > 1 ? b[b.length - 2] : b[0];
  return full && t ? full.total / Math.max(1, t.bucket_seconds) : 0;
}

const LOG_RANGE_MS: Record<QueryRange, number> = { "1h": 3_600_000, "6h": 21_600_000, "24h": 86_400_000, "7d": 604_800_000 };
const isoSecondOf = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

/**
 * The window just before `q`'s, as long as it, for the Patterns tab to compare against: the
 * smallest range that still reaches its start (the API clamps a window to its range), or null
 * when no range reaches that far back.
 */
export function previousWindow(q: Pick<LogsQuery, "range" | "from" | "to">, now: number): { range: QueryRange; from: string; to: string } | null {
  const end = q.to ? Date.parse(q.to) : now;
  const start = q.from ? Date.parse(q.from) : now - LOG_RANGE_MS[q.range];
  if (!(end > start)) return null;
  const from = start - (end - start);
  const range = LOG_RANGES.find((r) => LOG_RANGE_MS[r] >= now - from);
  return range ? { range, from: isoSecondOf(from), to: isoSecondOf(start) } : null;
}

/**
 * The earlier window's pattern counts to compare with, or null when it cannot stand for a whole
 * window: it holds no logs, or its oldest log is more than a tenth of the way in, as when logging
 * began during it. `limit` is how many patterns were asked for, so fewer means it lists them all.
 */
export function patternsBefore(patterns: readonly { pattern: string; count: number; first_seen: string }[], window: { from: string; to: string }, limit: number): { counts: ReadonlyMap<string, number>; complete: boolean } | null {
  if (patterns.length === 0) return null;
  const from = Date.parse(window.from);
  const oldest = Math.min(...patterns.map((p) => Date.parse(p.first_seen)));
  if (oldest - from > (Date.parse(window.to) - from) / 10) return null;
  return { counts: new Map(patterns.map((p) => [p.pattern, p.count])), complete: patterns.length < limit };
}

/** How a pattern's count compares with the window before: new, several times more or fewer, or about the same. */
export type PatternChange = { kind: "new" } | { kind: "more" | "fewer"; times: number } | { kind: "same" };

/**
 * A pattern's change against the window before. `before` is the earlier window's counts, null
 * when there is none to compare with; `complete` says it lists every earlier pattern, so a pattern
 * missing from it is new rather than only outside its largest. Null when it cannot be told.
 */
export function patternChange(count: number, before: ReadonlyMap<string, number> | null, pattern: string, complete: boolean): PatternChange | null {
  if (before === null) return null;
  const was = before.get(pattern);
  if (was === undefined) return complete ? { kind: "new" } : null;
  const ratio = count / Math.max(1, was);
  if (ratio >= 1.5) return { kind: "more", times: Math.round(ratio * 10) / 10 };
  if (ratio <= 1 / 1.5) return { kind: "fewer", times: Math.round((1 / ratio) * 10) / 10 };
  return { kind: "same" };
}

/** The Patterns tab without one pattern's logs. */
export function hidePatternHref(project: string, q: LogsQuery, pattern: string): string {
  return logsHref(project, q, { filters: withFilter(q.filters, `pattern:neq:${pattern}`) });
}

/** The logs of one pattern: the condition the Patterns tab opens a pattern with. */
export function patternHref(project: string, q: LogsQuery, pattern: string): string {
  return logsHref(project, q, { tab: "logs", filters: withFilter(q.filters, `pattern:eq:${pattern}`) });
}

/** The longest name of a saved view. */
export const VIEW_NAME_MAX = 128;

/**
 * What a saved view keeps of the page: its URL state without the page, the open log and Live,
 * which belong to a moment, not to the view.
 */
export function viewQuery(q: LogsQuery): string {
  return new URLSearchParams(logsUrlParams({ ...q, cursor: "", log: "", live: false, pins: [] })).toString();
}

/** The Logs page of a saved view's kept state; the page itself when the state is not one. */
export function viewHref(project: string, filter: Record<string, unknown> | null): string {
  const raw = typeof filter?.query === "string" ? filter.query : "";
  const q = parseLogsQuery(Object.fromEntries([...new URLSearchParams(raw).keys()].map((k) => [k, new URLSearchParams(raw).getAll(k)])));
  return logsHref(project, q);
}

/** The most logs one export holds. */
export const LOG_EXPORT_MAX = 10_000;

/** Where the page's state downloads as a file. */
export function logsExportHref(project: string, q: LogsQuery, format: "csv" | "jsonl"): string {
  const p = new URLSearchParams(logsUrlParams({ ...q, cursor: "", log: "", live: false, pins: [], tab: "logs" }));
  p.set("format", format);
  return `/api/projects/${encodeURIComponent(project)}/logs/export?${p}`;
}

/** A CSV cell: quoted when it holds a comma, quote or line break; formula starts are neutralised. */
function csvCell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CSV_COLUMNS = ["timestamp", "level", "message", "message_template", "logger_name", "endpoint_method", "endpoint_path", "status_code", "consumer_id", "trace_id", "request_span_id", "environment", "app_id"] as const;

export const logCsvHeader = (cols: readonly string[]): string => [...CSV_COLUMNS, ...cols.map((c) => `attr.${c}`)].map(csvCell).join(",");

export function logCsvLine(r: LogRow, cols: readonly string[]): string {
  return [...CSV_COLUMNS.map((c) => r[c] ?? ""), ...cols.map((c) => r.attributes?.[c] ?? "")].map(csvCell).join(",");
}

/** Every log of a trace on the Logs page, from another page (a trace, a request, an Issue). */
export function traceLogsHref(project: string, traceId: string): string {
  return logsHref(project, {}, { range: "7d", filters: [`trace_id:eq:${traceId}`] });
}

/**
 * traceLogsHref for a link offered elsewhere, or null when there is nothing to link: no trace id,
 * or this install has not released Logs (the page would only say Coming soon).
 */
export function releasedTraceLogsHref(released: boolean, project: string, traceId: string | null | undefined): string | null {
  return released && traceId ? traceLogsHref(project, traceId) : null;
}

/**
 * Whether a field's values are all different (an id, a timestamp): every value counted once and
 * more beyond them. Listing such values helps no one; the sidebar offers a search instead.
 */
export function highCardinality(values: readonly { count: number }[], hasMore: boolean): boolean {
  return hasMore && values.length >= 3 && values.every((v) => v.count <= 1);
}

/** The attribute keys the sidebar shows: the chosen ones, else the most seen. */
export function sidebarAttrs(q: LogsQuery, mostSeen: readonly string[]): string[] {
  return q.facets.length ? q.facets : mostSeen.slice(0, SIDEBAR_ATTRS);
}

/** The chosen attribute fields with `key` added or, when shown, removed. Starting from the defaults keeps them. */
export function toggleFacet(q: LogsQuery, shown: readonly string[], key: string): string[] {
  return shown.includes(key) ? shown.filter((k) => k !== key) : [...shown, key].slice(-MAX_SIDEBAR_ATTRS);
}

/** How to opt in to WARNING, INFO or DEBUG application logs on each SDK platform; the SDKs send errors only by default. */
export const optInSnippets = [
  { platform: "Python", option: 'capture_logs="info"', env: "APILENS_CAPTURE_LOGS=info" },
  { platform: "JavaScript", option: 'captureLogs: "info"', env: "APILENS_CAPTURE_LOGS=info" },
  { platform: "Java", option: "apilens.capture-logs=info", env: "APILENS_CAPTURE_LOGS=info" },
] as const;
