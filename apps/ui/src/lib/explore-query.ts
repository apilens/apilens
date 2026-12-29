// Explore's filter model and URL scheme (#1052, after Supabase Unified Logs): every filter is a
// condition `field · operator · value`, kept in the URL as a repeatable `?filter=field:op:value`
// and sent to the API in the same form. Facets (ticked values) and pills (the filter bar) are two
// views of the same list. Older Explore links (`?status=4xx&app=…`) are translated to it once, on
// load (`legacyConds`). Pure helpers, unit-tested in explore-query.test.ts.
import { normalizeStatus } from "./explore-filters";
import type { QueryRange } from "./identity";
import { isoSecond } from "./explore-timeline";
import { zoneLabel, zonedParts, zoned } from "./time-zone";

export type FieldKey =
  | "path"
  | "level"
  | "status"
  | "method"
  | "app"
  | "env"
  | "consumer"
  | "consumer_group"
  | "url"
  | "ip"
  | "user_agent"
  | "trace_id"
  | "latency"
  | "request_size"
  | "response_size"
  | "db_ms"
  | "http_ms"
  | "payload"
  | "sampled"
  | "release"
  | "commit"
  | ExtractedField;

/**
 * A field ingest extracts from each request (Go package fields): `body.<path>` (request body),
 * `response.<path>` (response body) or `query.<name>` (URL query), e.g. `body.customer.id`,
 * `response.items[].sku`, `query.page`. Paths keep their case (JSON keys are case-sensitive).
 */
export type ExtractedField = `${"body" | "response" | "query"}${"." | "[]"}${string}`;

const EXTRACTED_RE = /^(body|response|query)(\.[^\s:]+|\[\][^\s:]*)$/;
/** Whether `k` names an extracted field, as the API takes it (at most 256 bytes, no spaces or colons). */
export const isExtracted = (k: string): k is ExtractedField => k.length <= 256 && EXTRACTED_RE.test(k);
/** How an extracted field's namespace reads: Body, Response, Query. */
export const EXTRACTED_LABEL: Record<"body" | "response" | "query", string> = { body: "Request body", response: "Response body", query: "Query" };

export type Op = "eq" | "neq" | "contains" | "ncontains" | "gt" | "lt" | "between";

/** One condition of the filter set. Values are normalised (`parseCond`), so equal ones compare equal. */
export interface Cond {
  field: FieldKey;
  op: Op;
  value: string;
}

export interface FieldDef {
  key: FieldKey;
  label: string;
  ops: readonly Op[];
  /** Monospace values (codes, paths, ids). */
  mono?: boolean;
  placeholder?: string;
  hint?: string;
}

const TEXT_OPS: readonly Op[] = ["eq", "neq", "contains", "ncontains"];
const EQ_OPS: readonly Op[] = ["eq", "neq"];
const NUM_OPS: readonly Op[] = ["gt", "lt", "between"];

/** Every field the filter bar offers, in its menu's order. */
export const FIELDS: readonly FieldDef[] = [
  { key: "path", label: "Endpoint", ops: TEXT_OPS, mono: true, placeholder: "/orders/{id}" },
  { key: "level", label: "Level", ops: EQ_OPS, placeholder: "success, warning or error", hint: "success: under 400; warning: 4xx; error: 5xx." },
  { key: "status", label: "Status", ops: EQ_OPS, mono: true, placeholder: "404, 4xx or 500-503", hint: "A code (404), a class (4xx) or a range (500-503)." },
  { key: "method", label: "Method", ops: EQ_OPS, mono: true, placeholder: "GET" },
  { key: "app", label: "App", ops: EQ_OPS },
  { key: "env", label: "Environment", ops: EQ_OPS },
  { key: "consumer", label: "Consumer", ops: TEXT_OPS, placeholder: "A name or an ID" },
  { key: "consumer_group", label: "Consumer group", ops: TEXT_OPS },
  { key: "url", label: "URL", ops: TEXT_OPS, mono: true, placeholder: "?expand=", hint: "The URL as requested, with its query string." },
  { key: "ip", label: "Client IP", ops: TEXT_OPS, mono: true, placeholder: "203.0.113.7" },
  { key: "user_agent", label: "User agent", ops: TEXT_OPS },
  { key: "trace_id", label: "Trace ID", ops: TEXT_OPS, mono: true },
  { key: "latency", label: "Latency", ops: NUM_OPS, mono: true, placeholder: "500", hint: "Milliseconds; a range is 100-500." },
  { key: "request_size", label: "Request size", ops: NUM_OPS, mono: true, placeholder: "1024", hint: "Bytes; a range is 0-1024." },
  { key: "response_size", label: "Response size", ops: NUM_OPS, mono: true, placeholder: "1024", hint: "Bytes; a range is 0-1024." },
  { key: "db_ms", label: "DB time", ops: NUM_OPS, mono: true, placeholder: "100", hint: "Milliseconds the request spent in database calls; a range is 100-500. Only requests that reported their calls match." },
  { key: "http_ms", label: "Outbound time", ops: NUM_OPS, mono: true, placeholder: "500", hint: "Milliseconds the request spent in outbound HTTP calls; a range is 100-500. Only requests that reported their calls match." },
  {
    key: "payload",
    label: "Payload",
    ops: ["contains"],
    hint: "Searches request and response bodies, kept only for sampled requests with body capture on.",
  },
  { key: "sampled", label: "Sampling", ops: ["eq"], hint: "true: kept in full; false: sampled out to a base record." },
  { key: "release", label: "Release", ops: TEXT_OPS, mono: true, placeholder: "v2.3.1" },
  { key: "commit", label: "Commit", ops: TEXT_OPS, mono: true, placeholder: "abc1234" },
];

const EXTRACTED_OPS: readonly Op[] = ["eq", "neq", "contains", "ncontains", "gt", "lt", "between"];

/** An extracted field's definition: its path as the label, every operator (numbers compare as numbers). */
function extractedDef(k: ExtractedField): FieldDef {
  return {
    key: k,
    label: k,
    ops: EXTRACTED_OPS,
    mono: true,
    hint: "A value; ≥, ≤ and between compare numbers (a range is 10-50, or -5..10 with negatives).",
  };
}

export const fieldDef = (k: FieldKey): FieldDef => FIELDS.find((f) => f.key === k) ?? (isExtracted(k) ? extractedDef(k) : FIELDS[0]);
const isField = (k: string): k is FieldKey => FIELDS.some((f) => f.key === k) || isExtracted(k);

/** How an operator reads in a pill. */
export const OP_LABEL: Record<Op, string> = { eq: "=", neq: "≠", contains: "contains", ncontains: "does not contain", gt: "≥", lt: "≤", between: "between" };
/** How an operator reads to a screen reader. */
export const OP_WORDS: Record<Op, string> = { eq: "is", neq: "is not", contains: "contains", ncontains: "does not contain", gt: "at least", lt: "at most", between: "between" };

/** The most conditions one filter set holds, as the API allows. */
export const MAX_CONDS = 50;
const TEXT_MAX = 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METHOD_RE = /^[A-Za-z]{1,16}$/;

/** A signed number, for an extracted field's bounds. */
function signed(s: string): number | null {
  const t = s.trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function num(s: string, whole: boolean): number | null {
  const t = s.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || (whole && !Number.isSafeInteger(n))) return null;
  return n;
}

/**
 * A value as the field takes it, normalised (status lower case, methods upper case, app ids lower
 * case, ranges `a-b`), or null when the API would refuse it.
 */
export function normalizeValue(field: FieldKey, op: Op, raw: string): string | null {
  const v = raw.trim();
  // Release and commit `=` / `≠` take the empty value: requests without one (the "No release" row).
  if (v === "" && takesEmpty(field, op)) return "";
  if (v === "" || v.length > TEXT_MAX) return null;
  if (isExtracted(field)) {
    if (op === "gt" || op === "lt") {
      const n = signed(v);
      return n === null ? null : String(n);
    }
    if (op === "between") {
      const t = v.replace(/\s+/g, "");
      const m = t.match(/^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)$/) ?? t.match(/^(\d+(?:\.\d+)?)[-–](\d+(?:\.\d+)?)$/);
      const a = m ? signed(m[1]) : null;
      const b = m ? signed(m[2]) : null;
      return a === null || b === null || b < a ? null : a < 0 || b < 0 ? `${a}..${b}` : `${a}-${b}`;
    }
    return v;
  }
  switch (field) {
    case "status": {
      const s = normalizeStatus(v);
      return s ? s : null;
    }
    case "level": {
      const l = v.toLowerCase();
      return (LEVELS as readonly string[]).includes(l) ? l : null;
    }
    case "method":
      return METHOD_RE.test(v) ? v.toUpperCase() : null;
    case "app":
      return UUID_RE.test(v) ? v.toLowerCase() : null;
    case "env":
      return v.length <= 64 ? v : null;
    case "sampled":
      return v === "true" || v === "false" ? v : null;
    case "latency":
    case "db_ms":
    case "http_ms":
    case "request_size":
    case "response_size": {
      const whole = field === "request_size" || field === "response_size";
      if (op === "between") {
        const m = v.replace(/\s+/g, "").match(/^(\d+(?:\.\d+)?)[-–](\d+(?:\.\d+)?)$/);
        if (!m) return null;
        const a = num(m[1], whole);
        const b = num(m[2], whole);
        return a === null || b === null || b < a ? null : `${a}-${b}`;
      }
      const n = num(v, whole);
      return n === null ? null : String(n);
    }
    default:
      return v;
  }
}

/** The fields whose empty value is a filter (the API's `release:eq:`): requests without a release or commit. */
export const EMPTY_FIELDS = ["release", "commit"] as const;
/** Whether `field` takes an empty value with `op`: `=` and `≠` of release and commit. */
export const takesEmpty = (field: FieldKey, op: Op) => (EMPTY_FIELDS as readonly string[]).includes(field) && (op === "eq" || op === "neq");
/** How the empty value of release or commit reads: `No release`, `No commit`. */
export const emptyLabel = (field: (typeof EMPTY_FIELDS)[number]) => `No ${field}`;

/** A condition if `field`, `op` and `raw` make one the API takes, else null. */
export function makeCond(field: string, op: string, raw: string): Cond | null {
  // Built-in fields read in any case; an extracted path keeps its own (JSON keys are case-sensitive).
  const trimmed = field.trim();
  const f = isField(trimmed.toLowerCase()) && !isExtracted(trimmed) ? trimmed.toLowerCase() : trimmed;
  if (!isField(f)) return null;
  const o = op.trim().toLowerCase() as Op;
  if (!fieldDef(f).ops.includes(o)) return null;
  const value = normalizeValue(f, o, raw);
  return value === null ? null : { field: f, op: o, value };
}

/** Reads `field:op:value` (the value may hold colons). */
export function parseCond(s: string): Cond | null {
  const i = s.indexOf(":");
  const j = i < 0 ? -1 : s.indexOf(":", i + 1);
  if (i < 0 || j < 0) return null;
  return makeCond(s.slice(0, i), s.slice(i + 1, j), s.slice(j + 1));
}

/** `field:op:value`, as the URL and the API carry a condition. */
export const condString = (c: Cond) => `${c.field}:${c.op}:${c.value}`;
export const sameCond = (a: Cond, b: Cond) => a.field === b.field && a.op === b.op && a.value === b.value;
export const sameConds = (a: readonly Cond[], b: readonly Cond[]) => a.length === b.length && a.every((c, i) => sameCond(c, b[i]));

/** The conditions without repeats, at most MAX_CONDS. */
export function dedupe(conds: readonly Cond[]): Cond[] {
  const out: Cond[] = [];
  for (const c of conds) if (!out.some((x) => sameCond(x, c))) out.push(c);
  return out.slice(0, MAX_CONDS);
}

type SearchParams = Record<string, string | string[] | undefined>;
const all = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const first = (v: string | string[] | undefined) => all(v)[0];

/** The `?filter=` conditions of search params; invalid ones are dropped. */
export function parseConds(params: SearchParams): Cond[] {
  return dedupe(all(params.filter).map(parseCond).filter((c): c is Cond => c !== null));
}

// Older Explore links --------------------------------------------------------------------------

/** The search params older Explore links used for filters, the timeline's jump point and the open request. */
export const LEGACY_KEYS = [
  "env",
  "app",
  "method",
  "status",
  "path",
  "q",
  "url_contains",
  "payload_contains",
  "consumer_id",
  "consumer_group",
  "ip",
  "trace_id",
  "request_size_min",
  "request_size_max",
  "response_size_min",
  "response_size_max",
  "latency_min",
  "latency_max",
  "sampled",
  "at",
  "request",
] as const;

/** Whether search params hold any parameter of the older scheme (the page then rewrites the URL). */
export const hasLegacy = (params: SearchParams) => LEGACY_KEYS.some((k) => params[k] !== undefined);

/**
 * The conditions an older Explore link meant: `?status=4xx,5xx` is two status `=` conditions (any
 * matches), `?latency_min=100&latency_max=500` one `between`, `?q=` (free text) a path `contains`.
 * Values the API would refuse are dropped, as before.
 */
export function legacyConds(params: SearchParams): Cond[] {
  const out: Cond[] = [];
  const add = (field: FieldKey, op: Op, raw: string | undefined) => {
    if (raw === undefined) return;
    const c = makeCond(field, op, raw);
    if (c) out.push(c);
  };
  add("env", "eq", first(params.env));
  add("app", "eq", first(params.app));
  add("method", "eq", first(params.method));
  const status = normalizeStatus(first(params.status) ?? "");
  if (status) for (const t of status.split(",")) add("status", "eq", t);
  add("path", "eq", first(params.path));
  add("path", "contains", first(params.q));
  add("url", "contains", first(params.url_contains));
  add("payload", "contains", first(params.payload_contains));
  add("consumer", "eq", first(params.consumer_id));
  add("consumer_group", "eq", first(params.consumer_group));
  add("ip", "eq", first(params.ip));
  add("trace_id", "eq", first(params.trace_id));
  for (const [field, lo, hi] of [
    ["request_size", "request_size_min", "request_size_max"],
    ["response_size", "response_size_min", "response_size_max"],
    ["latency", "latency_min", "latency_max"],
  ] as const) {
    const a = first(params[lo]);
    const b = first(params[hi]);
    if (a !== undefined && b !== undefined && makeCond(field, "gt", a) && makeCond(field, "lt", b)) add(field, "between", `${a}-${b}`);
    else {
      add(field, "gt", a);
      add(field, "lt", b);
    }
  }
  add("sampled", "eq", first(params.sampled));
  return dedupe(out);
}

// Page state ------------------------------------------------------------------------------------

/**
 * A time range ending now, as a duration token: `10m`, `1h`, `3h`, `24h`, `7d`, or any other
 * length up to the API's 7 days (`2h` typed in the date picker, `15m` and `6h` from older links).
 */
export type ExploreRange = `${number}${"m" | "h" | "d"}`;
/** The presets of the time range picker (Supabase's REPORTS_DATEPICKER_HELPERS, up to the API's 7 days). */
export const EXPLORE_RANGES: readonly ExploreRange[] = ["10m", "30m", "1h", "3h", "24h", "7d"];
/** Explore opens on the last 24 hours (left out of the URL, so `?range=1h` is written explicitly). */
export const DEFAULT_RANGE: ExploreRange = "24h";
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const UNIT_WORD = { m: "minute", h: "hour", d: "day" } as const;
/** The longest range the query API reads (it clamps anything older to 7 days). */
export const MAX_RANGE_MS = 7 * UNIT_MS.d;
const API_RANGES: readonly QueryRange[] = ["1h", "6h", "24h", "7d"];
const API_RANGE_MS: Record<QueryRange, number> = { "1h": 3_600_000, "6h": 6 * 3_600_000, "24h": 86_400_000, "7d": MAX_RANGE_MS };

const TOKEN_RE = /^(\d{1,5})(m|h|d)$/;

/** How long `r` reaches back, in ms (the default's 24 hours for anything that is not a token). */
export function rangeMs(r: string): number {
  const m = TOKEN_RE.exec(r);
  return m ? Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS] : 24 * UNIT_MS.h;
}

/**
 * A date-picker pick on the analytics pages (Traffic, Consumers, AI): one of the page's `presets`
 * stays a range; any other pick (a typed duration, days on the calendar) becomes a window ending
 * at its end, or `now`, in whole seconds.
 */
export function pickedScope(r: { range: string; from?: string; to?: string }, presets: readonly string[], now = Date.now()): { range: string } | { from: string; to: string } {
  if (!r.from && presets.includes(r.range)) return { range: r.range };
  const end = r.to ? Date.parse(r.to) : now;
  const start = r.from ? Date.parse(r.from) : end - rangeMs(r.range);
  const iso = (t: number) => new Date(Math.floor(t / 1000) * 1000).toISOString().replace(".000Z", "Z");
  return { from: iso(start), to: iso(end) };
}

/** An analytics page's range or window as Explore's query, for Explore's time range controls. */
export const asExploreQuery = (q: { range: string; from?: string; to?: string }): ExploreQuery => ({
  range: q.range as ExploreRange,
  from: q.from || undefined,
  to: q.to || undefined,
  conds: [],
});

/**
 * The token of a length in ms, whole minutes: in days from 2 days on when whole, else in hours
 * when whole, else minutes (`1h`, `24h`, `2d`, `90m`). Clamped to 1 minute to 7 days.
 */
export function rangeOfMs(ms: number): ExploreRange {
  const min = Math.min(MAX_RANGE_MS / UNIT_MS.m, Math.max(1, Math.round(ms / UNIT_MS.m)));
  if (min % 1440 === 0 && min >= 2880) return `${min / 1440}d`;
  if (min % 60 === 0) return `${min / 60}h`;
  return `${min}m`;
}

/**
 * The range of a `?range=` value: any duration token (`7d`, `15m`, `6h`, `90m`), normalised
 * (`60m` is `1h`) and capped at the API's 7 days (`30d` reads 7 days), or null when it is not one.
 */
export function parseRange(v: string | undefined): ExploreRange | null {
  const m = TOKEN_RE.exec((v ?? "").trim().toLowerCase());
  if (!m || Number(m[1]) <= 0) return null;
  return rangeOfMs(Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS]);
}

/** A range in words, as Supabase's helpers say them: `60 minutes` for the hour, `3 hours`, `7 days`. */
export function rangeWords(r: ExploreRange): string {
  const m = TOKEN_RE.exec(r);
  if (!m) return "60 minutes";
  if (r === "1h") return "60 minutes";
  const n = Number(m[1]);
  const unit = m[2] as keyof typeof UNIT_WORD;
  return `${n} ${UNIT_WORD[unit]}${n === 1 ? "" : "s"}`;
}

/**
 * Explore's state, all of it in the URL: a range ending now (`?range=`) or a custom window
 * (`?from=&to=`, either end may be open), the conditions (`?filter=`), and the open request
 * (`?id=`, the detail panel).
 */
export interface ExploreQuery {
  range: ExploreRange;
  from?: string;
  to?: string;
  conds: Cond[];
  id?: string;
}

function timeParam(v: string | undefined): string | undefined {
  if (!v || v.length > 40) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : isoSecond(t);
}

const ID_RE = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * Reads the page state from search params, older links included: their filters become conditions
 * after any `?filter=` ones, their jump point (`?at=`) the window's end and their open request
 * (`?request=`) the `?id=`.
 */
export function readExploreUrl(params: SearchParams): ExploreQuery {
  // Any duration token is honoured (`?range=7d`, and `15m` / `6h` from links made before the
  // presets changed); only a value that is not one falls back to the default 24 hours.
  const q: ExploreQuery = { range: parseRange(first(params.range)) ?? DEFAULT_RANGE, conds: [] };
  let from = timeParam(first(params.from));
  let to = timeParam(first(params.to)) ?? timeParam(first(params.at));
  if (from && to && Date.parse(from) >= Date.parse(to)) {
    from = undefined;
    to = undefined;
  }
  if (from) q.from = from;
  if (to) q.to = to;
  q.conds = dedupe([...parseConds(params), ...legacyConds(params)]);
  const id = first(params.id) ?? first(params.request);
  if (id && ID_RE.test(id)) q.id = id;
  return q;
}

/** The search entries of `q`, in a fixed order, defaults left out. */
export function queryEntries(q: Partial<ExploreQuery>): [string, string][] {
  const out: [string, string][] = [];
  // The range matters unless the window has a start: `?to=` alone reaches back by it.
  if (q.range && q.range !== DEFAULT_RANGE && !q.from) out.push(["range", q.range]);
  if (q.from) out.push(["from", q.from]);
  if (q.to) out.push(["to", q.to]);
  for (const c of q.conds ?? []) out.push(["filter", condString(c)]);
  if (q.id) out.push(["id", q.id]);
  return out;
}

const search = (entries: [string, string][]) => {
  const s = new URLSearchParams(entries).toString();
  return s ? `?${s}` : "";
};

/** Explore's URL for `q`. */
export function exploreUrl(project: string, q: Partial<ExploreQuery>): string {
  return `/project/${encodeURIComponent(project)}/explore${search(queryEntries(q))}`;
}

/** Whether the state is a custom window (an end in the past, or a fixed start), not a live range. */
export const isCustom = (q: Pick<ExploreQuery, "from" | "to">) => Boolean(q.from || q.to);

/**
 * The window the API reads for `q` at `now`: the API's range (1h, 6h, 24h or 7d) that holds it,
 * and `from`/`to` inside it. 15m is the last 15 minutes of 1h; a custom window picks the smallest
 * range reaching back to its start (the API clamps anything older to 7 days).
 */
export function apiWindow(q: Pick<ExploreQuery, "range" | "from" | "to">, now: number): { range: QueryRange; from?: string; to?: string } {
  if (!isCustom(q)) {
    const ms = rangeMs(q.range);
    const exact = API_RANGES.find((r) => API_RANGE_MS[r] === ms);
    if (exact) return { range: exact };
    return { range: API_RANGES.find((r) => ms <= API_RANGE_MS[r]) ?? "7d", from: isoSecond(now - ms) };
  }
  const start = q.from ? Date.parse(q.from) : (q.to ? Date.parse(q.to) : now) - rangeMs(q.range);
  const reach = now - start;
  const range = API_RANGES.find((r) => reach <= API_RANGE_MS[r]) ?? "7d";
  return { range, ...(q.from ? { from: q.from } : { from: isoSecond(start) }), ...(q.to ? { to: q.to } : {}) };
}

/** The window `q` covers at `now`, in ms. */
export function windowSpan(q: Pick<ExploreQuery, "range" | "from" | "to">, now: number): { start: number; end: number } {
  const end = q.to ? Date.parse(q.to) : now;
  const start = q.from ? Date.parse(q.from) : end - rangeMs(q.range);
  return { start, end };
}

/** The fewest and most bars a named bucket width may draw before the server picks the width. */
const MIN_BARS = 30;
const MAX_BARS = 120;

/**
 * The timeline's bucket width: a minute, hour or day when that draws the window in 30 to 120
 * bars, else undefined, so the server picks the finest width that draws it in at most 100. A
 * 10-hour window at one-minute buckets drew 600 hairline bars, a 3-minute one three slabs.
 */
export function bucketFor(q: Pick<ExploreQuery, "range" | "from" | "to">, now: number): "minute" | "hour" | "day" | undefined {
  const { start, end } = windowSpan(q, now);
  const span = end - start;
  const widths = [
    ["minute", 60_000],
    ["hour", 3_600_000],
    ["day", 86_400_000],
  ] as const;
  return widths.find(([, ms]) => span / ms >= MIN_BARS && span / ms <= MAX_BARS)?.[0];
}

/** The API query of `q` at `now`: its window and its conditions as `filter` values. */
export function apiQuery(q: Pick<ExploreQuery, "range" | "from" | "to" | "conds">, now: number): { range: QueryRange; from?: string; to?: string; filter: string[] } {
  return { ...apiWindow(q, now), filter: apiConds(q.conds).map(condString) };
}

/** The search string a Route Handler is called with: the page state (no `?id=`) plus `extra`. */
export function routeSearch(q: Pick<ExploreQuery, "range" | "from" | "to" | "conds">, extra: Record<string, string> = {}): string {
  return search([...queryEntries({ range: q.range === DEFAULT_RANGE ? undefined : q.range, from: q.from, to: q.to, conds: q.conds }), ...Object.entries(extra)]);
}

// Words -----------------------------------------------------------------------------------------

const DAY: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const TIME: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };

/** An instant for the range button, in `tz`: `Nov 5, 14:05`. */
export function shortInstant(iso: string, tz: string): string {
  const t = Date.parse(iso);
  return `${zoned("en-US", DAY, tz).format(t)}, ${zoned("en-US", TIME, tz).format(t)}`;
}

/** What the range button says: `Last 1 hour`, or the custom window `Nov 5, 10:00 – 11:00 IST`. */
export function rangeText(q: Pick<ExploreQuery, "range" | "from" | "to">, tz: string): string {
  if (!isCustom(q)) return `Last ${rangeWords(q.range)}`;
  const end = q.to ? Date.parse(q.to) : Date.now();
  const from = q.from ? shortInstant(q.from, tz) : `${rangeWords(q.range)} before`;
  const to = q.to ? shortInstant(q.to, tz) : "now";
  return `${from} – ${to} ${zoneLabel(tz, end)}`;
}

/** The time range in a sentence: `the last 1 hour`, `Nov 5, 10:00 – 11:00 IST`. */
export const rangeSentence = (q: Pick<ExploreQuery, "range" | "from" | "to">, tz: string) => (isCustom(q) ? rangeText(q, tz) : `the last ${rangeWords(q.range)}`);

/** A pill's value as people read it: an app's name, a consumer's name, `100–500 ms`, `2 KB`. */
export function valueText(c: Cond, names: { app?: (id: string) => string | null; consumer?: (id: string) => string | null } = {}): string {
  switch (c.field) {
    case "app":
      return names.app?.(c.value) ?? c.value.slice(0, 8);
    case "consumer":
      return c.op === "eq" || c.op === "neq" ? (names.consumer?.(c.value) ?? c.value) : c.value;
    case "latency":
    case "db_ms":
    case "http_ms":
      return `${c.value.replace("-", "–")} ms`;
    case "request_size":
    case "response_size":
      return `${c.value.replace("-", "–")} B`;
    case "sampled":
      return c.value === "true" ? "kept in full" : "sampled out";
    case "level":
      return `${c.value[0].toUpperCase()}${c.value.slice(1)}`;
    case "release":
    case "commit":
      return c.value === "" ? "none" : c.value;
    default:
      return c.value;
  }
}

/** A pill in words, for its label and the screen reader: `Status is 4xx`. */
export function condWords(c: Cond, names?: Parameters<typeof valueText>[1]): string {
  return `${fieldDef(c.field).label} ${OP_WORDS[c.op]} ${valueText(c, names)}`;
}

// Levels ----------------------------------------------------------------------------------------

/**
 * Supabase Unified Logs' levels (DataTable.constants.ts LEVELS). An HTTP row's level is its status:
 * 5xx error, 4xx warning, anything else success (UnifiedLogs.queries.ts LEVEL_EXPR: `>= 500` error,
 * `BETWEEN 400 AND 499` warning, `ELSE 'success'`), so success is every code under 400.
 */
export const LEVELS = ["success", "warning", "error"] as const;
export type Level = (typeof LEVELS)[number];
/** The status classes a level covers, as a status condition value. */
const LEVEL_STATUS: Record<Level, string> = { success: "1xx,2xx,3xx", warning: "4xx", error: "5xx" };
/** The class a level's facet row names (UnifiedLogs.utils.ts getLevelLabel). */
export const LEVEL_CLASS: Record<Level, string> = { success: "2xx", warning: "4xx", error: "5xx" };

/** A status code's level. */
export const levelOf = (code: number): Level => (code >= 500 ? "error" : code >= 400 ? "warning" : "success");

/*
 * Level and Status (#b5): one hierarchy on status_code, not two ANDed filters.
 *
 *   A level is the set of its codes (success: under 400, warning: 4xx, error: 5xx), and a ticked
 *   Status term refines its level. The rows shown are, for each ticked level, its ticked codes if
 *   it has any, else the whole level; with no level ticked, just the ticked codes. Different
 *   levels are alternatives (OR), as two values of one facet always are. So `Level = Warning` +
 *   `Status = 404` reads "warnings, only 404s", never the empty AND it used to be, and
 *   `Level = Warning` + `Level = Error` + `Status = 500` reads "every warning, and the 500s".
 *
 * Kept true by the actions, not re-derived:
 *   - ticking a code while some level is ticked ticks the code's level too (`withCodeLevels`);
 *   - unticking a level drops its codes (`untickLevel`), so a code never outlives its level;
 *   - the Status facet lists only codes inside the ticked levels (`statusInLevels`), and the
 *     Level counts are whole-level totals, so no count is of an impossible combination.
 * Exclusions (`≠`) stay exclusions: `Level ≠ Error` and `Status ≠ 404` are ANDed as before.
 * Older `?filter=status:…` links carry no level, so they read exactly as before.
 */

/** The level a status term sits in (`404`, `4xx`, `500-503`), or null for a range across levels. */
export function termLevel(term: string): Level | null {
  const t = term.trim().toLowerCase();
  const cls = /^([1-5])xx$/.exec(t);
  if (cls) return levelOf(Number(cls[1]) * 100);
  const [lo, hi] = t.split("-").map(Number);
  if (!Number.isFinite(lo)) return null;
  const a = levelOf(lo);
  return hi === undefined || (Number.isFinite(hi) && levelOf(hi) === a) ? a : null;
}

/** The ticked levels: the level `=` conditions. */
export const tickedLevels = (conds: readonly Cond[]): Level[] => ticked(conds, "level") as Level[];

/** The ticked status terms inside `level`. */
export const levelCodes = (conds: readonly Cond[], level: Level): string[] => ticked(conds, "status").filter((t) => t.split(",").every((x) => termLevel(x) === level));

/** How a Level checkbox reads: on (ticked, whole or refined), partial (only codes of it ticked), off. */
export function levelState(conds: readonly Cond[], level: Level): "on" | "partial" | "off" {
  if (tickedLevels(conds).includes(level)) return levelCodes(conds, level).length ? "partial" : "on";
  return levelCodes(conds, level).length ? "partial" : "off";
}

/** While any level is ticked, every ticked code's level is ticked too (a code refines its level). */
export function withCodeLevels(conds: readonly Cond[]): Cond[] {
  const levels = tickedLevels(conds);
  if (!levels.length) return [...conds];
  const add = new Set<Level>();
  for (const t of ticked(conds, "status")) {
    const l = termLevel(t);
    if (l && !levels.includes(l)) add.add(l);
  }
  if (!add.size) return [...conds];
  return dedupe([...conds.filter((c) => !(c.field === "level" && c.op === "neq" && add.has(c.value as Level))), ...[...add].map((l): Cond => ({ field: "level", op: "eq", value: l }))]);
}

/** Unticks a level and the codes refining it. */
export function untickLevel(conds: readonly Cond[], level: Level): Cond[] {
  return conds.filter((c) => !(c.field === "level" && c.value === level) && !(c.field === "status" && c.op === "eq" && c.value.split(",").every((x) => termLevel(x) === level)));
}

/**
 * A Level checkbox clicked: off → the whole level; on or partial → off, its codes with it.
 * Ticking a level while codes of other levels stand alone ticks their levels too.
 */
export function toggleLevel(conds: readonly Cond[], level: Level): Cond[] {
  if (levelState(conds, level) !== "off") return untickLevel(conds, level);
  return withCodeLevels(toggleValue(conds, "level", level, true));
}

/** A Status checkbox clicked: ticks (with its level, while levels are ticked) or unticks the code. */
export const toggleStatus = (conds: readonly Cond[], code: string, on: boolean): Cond[] => withCodeLevels(toggleValue(conds, "status", code, on));

/** Whether a status code is listed by the Status facet: inside a ticked level, or any with none ticked. */
export function statusInLevels(code: number, conds: readonly Cond[]): boolean {
  const levels = tickedLevels(conds);
  const neq = conds.filter((c) => c.field === "level" && c.op === "neq").map((c) => c.value as Level);
  const l = levelOf(code);
  return (!levels.length || levels.includes(l)) && !neq.includes(l);
}

/**
 * The conditions as the API takes them. The API has no level: the ticked levels and codes become
 * one status `=` group (any matches): each ticked level's codes, or the whole level when it has
 * none, plus codes whose level is not ticked; `Level ≠` becomes status exclusions.
 */
export function apiConds(conds: readonly Cond[]): Cond[] {
  const levels = tickedLevels(conds);
  const neq = conds.filter((c) => c.field === "level" && c.op === "neq").map((c) => c.value as Level);
  const out = conds.filter((c) => c.field !== "level");
  if (!levels.length && !neq.length) return out;
  const eq: Cond[] = [];
  if (levels.length) {
    for (const l of LEVELS) if (levels.includes(l) && !levelCodes(conds, l).length) eq.push({ field: "status", op: "eq", value: LEVEL_STATUS[l] });
  }
  const excl = neq.map((l): Cond => ({ field: "status", op: "neq", value: LEVEL_STATUS[l] }));
  // A level ticked whole adds to the codes; every level ticked whole and nothing else is no filter.
  const whole = eq.length === LEVELS.length && !ticked(conds, "status").length;
  return dedupe([...out, ...(whole ? [] : eq), ...excl]);
}

/** Whether a status code matches one status term: a code (404), a class (4xx) or a range (500-503). */
export function statusTermHit(code: number, term: string): boolean {
  const t = term.trim().toLowerCase();
  if (/^[1-5]xx$/.test(t)) return Math.floor(code / 100) === Number(t[0]);
  const [lo, hi] = t.split("-").map(Number);
  return hi === undefined ? code === lo : code >= lo && code <= hi;
}

/** Whether a status code passes the status and level conditions: any `=` term, no `≠` term. */
export function statusHit(code: number, conds: readonly Cond[]): boolean {
  const own = apiConds(conds).filter((c) => c.field === "status");
  const eq = own.filter((c) => c.op === "eq").flatMap((c) => c.value.split(","));
  const neq = own.filter((c) => c.op === "neq").flatMap((c) => c.value.split(","));
  return (!eq.length || eq.some((t) => statusTermHit(code, t))) && !neq.some((t) => statusTermHit(code, t));
}

// Facets ----------------------------------------------------------------------------------------

/** The fields the facet sidebar lists, in its order. */
export const FACET_FIELDS = ["status", "app", "release", "env", "method", "path", "consumer", "consumer_group"] as const;
export type FacetField = (typeof FACET_FIELDS)[number];
/** Fields the filter bar suggests values for (from the facets API): the facets, commit, client IP and extracted fields. */
export type SuggestField = FacetField | "commit" | "ip" | ExtractedField;
// Client IP suggests too: the busiest 20, or those matching what is typed, never the whole list.
export const suggestsValues = (f: string): f is SuggestField => (FACET_FIELDS as readonly string[]).includes(f) || f === "commit" || f === "ip" || isExtracted(f);
/**
 * The facet sidebar, in its order: Level first, then Status, as Supabase Unified Logs lists them
 * (UnifiedLogs.fields.tsx: Level, Status, Method, Pathname). Level has no counts of its own in the
 * API: its rows sum the Status counts.
 */
export const PANEL_FIELDS = ["level", "status", "app", "release", "env", "method", "path", "consumer", "consumer_group"] as const;
export type PanelField = (typeof PANEL_FIELDS)[number];

/** The values of `field` ticked in the facets: its `=` conditions. */
export const ticked = (conds: readonly Cond[], field: FieldKey): string[] => conds.filter((c) => c.field === field && c.op === "eq").map((c) => c.value);

/** Ticks (adds an `=`) or unticks (removes it) one value of a facet; an exclusion of it goes. */
export function toggleValue(conds: readonly Cond[], field: FieldKey, value: string, on: boolean): Cond[] {
  const rest = conds.filter((c) => !(c.field === field && (c.op === "eq" || c.op === "neq") && c.value === value));
  if (!on) return rest;
  const c = makeCond(field, "eq", value);
  return c ? dedupe([...rest, c]) : rest;
}

/** "Only": the field's conditions replaced by one `=` of this value. */
export function onlyValue(conds: readonly Cond[], field: FieldKey, value: string): Cond[] {
  const rest = conds.filter((c) => c.field !== field);
  const c = makeCond(field, "eq", value);
  return c ? [...rest, c] : rest;
}

/** A facet's reset: every condition on the field goes. */
export const clearField = (conds: readonly Cond[], field: FieldKey): Cond[] => conds.filter((c) => c.field !== field);

/** The status class of a code or term (`404` → `4xx`, `5xx` → `5xx`, `500-503` → `5xx`). */
export function termClass(term: string): string {
  const m = term.match(/^([1-5])/);
  return m ? `${m[1]}xx` : "";
}

/**
 * The status classes the chart draws: all of them, unless status conditions leave some out. A
 * class stays when an `=` condition overlaps it (or there is none) and no `≠` excludes it whole.
 */
export function shownClasses(all: readonly Cond[]): Set<"2xx" | "4xx" | "5xx"> {
  const conds = apiConds(all);
  const eq = conds.filter((c) => c.field === "status" && c.op === "eq").flatMap((c) => c.value.split(","));
  const neq = conds.filter((c) => c.field === "status" && c.op === "neq").flatMap((c) => c.value.split(","));
  const out = new Set<"2xx" | "4xx" | "5xx">();
  // The chart's grey layer is everything under 400.
  const groups: ["2xx" | "4xx" | "5xx", string[]][] = [
    ["2xx", ["1xx", "2xx", "3xx"]],
    ["4xx", ["4xx"]],
    ["5xx", ["5xx"]],
  ];
  for (const [layer, classes] of groups) {
    const kept = !eq.length || eq.some((t) => classes.includes(termClass(t)) || (t.includes("-") && classes.includes(termClass(t.split("-")[1]))));
    const excluded = classes.every((cls) => neq.includes(cls));
    if (kept && !excluded) out.add(layer);
  }
  return out;
}

/** A count for a facet row: `950`, `1.2k`, `3.4M`. */
export function compactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "–";
  if (n < 1000) return String(Math.round(n));
  const units: [number, string][] = [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "k"],
  ];
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size;
      return `${v < 9.95 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)}${unit}`;
    }
  }
  return String(n);
}

// Typed filters ---------------------------------------------------------------------------------

const TYPED_OPS: [string, Op][] = [
  ["!~", "ncontains"],
  ["!=", "neq"],
  ["≠", "neq"],
  [">=", "gt"],
  ["<=", "lt"],
  [">", "gt"],
  ["<", "lt"],
  ["~", "contains"],
  ["=", "eq"],
  [":", "eq"],
];

const FIELD_ALIASES: Record<string, FieldKey> = { environment: "env", consumer_id: "consumer", group: "consumer_group", trace: "trace_id", ua: "user_agent", size: "response_size", db: "db_ms", db_time: "db_ms", http: "http_ms", http_time: "http_ms", outbound: "http_ms", outbound_ms: "http_ms", outbound_time: "http_ms" };

/**
 * What the filter bar makes of typed text: `status:500`, `method != GET`, `latency > 500`,
 * `path ~ /orders` for a field, operator and value; `latency 100-500` for a range. Any other
 * text is a path `contains`.
 */
export function typedCond(text: string): Cond | null {
  const t = text.trim();
  if (!t) return null;
  const m = t.match(/^([a-z_]+)\s*(.*)$/i);
  if (m) {
    const name = m[1].toLowerCase();
    const field = isField(name) ? name : FIELD_ALIASES[name];
    if (field) {
      const rest = m[2];
      for (const [sym, op] of TYPED_OPS) {
        if (!rest.startsWith(sym)) continue;
        const value = rest.slice(sym.length).trim();
        const ops = fieldDef(field).ops;
        if (ops.includes(op)) return makeCond(field, op, value);
        // `latency=100-500` and `latency:100-500` read as a range.
        if (op === "eq" && ops.includes("between")) return makeCond(field, "between", value) ?? makeCond(field, "gt", value);
        if (op === "eq" && field === "payload") return makeCond(field, "contains", value);
        return null;
      }
    }
  }
  return makeCond("path", "contains", t);
}

/**
 * Converts the local wall time `local` (`2026-11-05T10:30`, what a datetime-local input holds) in
 * `tz` to an instant, or null when it is not a time.
 */
export function zonedInputToIso(local: string, tz: string): string | null {
  const m = local.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  // The zone's offset at that wall time, found by reading the guess back (twice, for DST edges).
  let at = wall;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(at, tz);
    const seen = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
    at += wall - seen;
  }
  return isoSecond(at);
}

/** URLSearchParams as a record, repeated keys (`filter`) as lists. */
export function paramsRecord(sp: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const k of new Set(sp.keys())) {
    const v = sp.getAll(k);
    out[k] = v.length === 1 ? v[0] : v;
  }
  return out;
}

/** The most rows one read of the log answers; the table loads the next page as it nears the end. */
export const PAGE_SIZE = 100;
/** How often Live reads newer rows (Supabase's 10 s). */
export const LIVE_POLL_MS = 10_000;
/** How long the URL waits after the last filter change before it is written. */
export const URL_DEBOUNCE_MS = 250;

/** An instant as a datetime-local input shows it in `tz`: `2026-11-05T10:30`. */
export function isoToZonedInput(iso: string, tz: string): string {
  const p = zonedParts(Date.parse(iso), tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month + 1)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

// Durations typed in the date picker or the filter box (#1061, after Supabase's LogsDatePicker) --

/**
 * A relative duration as Supabase's date picker takes it (`e.g. 2h, 30m, 7d`), with an optional
 * `last`: its range token and its words (`Last 2 hours`), or null. At most the API's 7 days.
 */
export function parseDuration(text: string): { range: ExploreRange; ms: number; words: string } | null {
  const m = text
    .trim()
    .toLowerCase()
    .replace(/^last\s+/, "")
    .match(/^(\d{1,5})\s*(m|min|mins|minutes?|h|hrs?|hours?|d|days?)$/);
  if (!m) return null;
  const n = Number(m[1]);
  const ms = n * UNIT_MS[m[2][0] as keyof typeof UNIT_MS];
  if (n <= 0 || ms > MAX_RANGE_MS) return null;
  const range = rangeOfMs(ms);
  return { range, ms, words: `Last ${rangeWords(range)}` };
}

/** The preset of a range (`1h` for 60 minutes), or null when the picker does not list it. */
export const presetOf = (ms: number): ExploreRange | null => EXPLORE_RANGES.find((r) => rangeMs(r) === ms) ?? null;

/**
 * Time typed in the filter box: `time:2h`, `date: last 24h`, `time=15m`. The range it asks for
 * (it becomes the sidebar's Time Range, not a pill), or null.
 */
export function typedTime(text: string): { range: ExploreRange } | null {
  const m = text.trim().match(/^(?:time|date)\s*[:=]\s*(.+)$/i);
  if (!m) return null;
  const d = parseDuration(m[1]);
  return d ? { range: d.range } : null;
}
