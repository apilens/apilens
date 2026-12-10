// Explore (#585, filters #586): the project's request log, newest first, read again every 5 s while live.
// Pure helpers (URL state, row formatting, the virtual window, keyboard moves, the poll answer),
// unit-tested in explore.test.ts.
import { RANGE_LABEL } from "./consumers";
import { type ExploreFilters, NO_FILTERS, filterEntries, normalizeStatus, parseFilters } from "./explore-filters";
import { type ExploreWindow, chartWindow, instantText, isoSecond, logWindow, parseWindow, windowEntries, windowText } from "./explore-timeline";
import type { QueryRange, RequestRow } from "./identity";
import { TRAIL_PARAM, trailHrefs } from "./pagination";
import { sameDay, zonedParts } from "./time-zone";
import { projectHref } from "./routes";

export const EXPLORE_RANGES: readonly QueryRange[] = ["1h", "6h", "24h", "7d"];
export const DEFAULT_RANGE: QueryRange = "1h";
/** The most rows one page of `GET /requests` answers, and what the log shows. */
export const LOG_LIMIT = 200;
/** How often the log reads again while live. Every range ends now, so the log can always be live. */
export const LOG_POLL_MS = 5_000;
/** Height of one row in px; the virtual window depends on it, so the CSS uses the same number. */
export const ROW_HEIGHT = 32;
/** Rows rendered above and below the visible ones. */
export const OVERSCAN = 8;
/**
 * Latency thresholds in ms, as Apdex reads them with its default 500 ms target: up to the target
 * is satisfied, up to four times it tolerated, above that frustrated.
 */
export const LATENCY_SLOW_MS = 500;
export const LATENCY_FRUSTRATED_MS = 2_000;

/**
 * The page's state, all of it in the URL: `?range=`, the timeline's zoom and jump point (#587,
 * `?from=&to=&at=`) and the filters (#586) under their API names.
 */
export interface ExploreState extends ExploreWindow {
  range: QueryRange;
  filters: ExploreFilters;
}

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Reads the page state from search params; anything unknown or invalid falls back to the default. */
export function parseExploreQuery(params: SearchParams): ExploreState {
  const range = first(params.range);
  return { range: EXPLORE_RANGES.includes(range as QueryRange) ? (range as QueryRange) : DEFAULT_RANGE, ...parseWindow(params), filters: parseFilters(params) };
}

/**
 * The search string of `q` (with its `?`, or ""), defaults left out, then `w` (the window) and the
 * filters, each in a fixed order.
 */
function exploreSearch(q: Partial<ExploreState>, withRange: boolean, w: ExploreWindow): string {
  const p = new URLSearchParams();
  if (q.range && (withRange || q.range !== DEFAULT_RANGE)) p.set("range", q.range);
  for (const [k, v] of windowEntries(w)) p.set(k, v);
  for (const [k, v] of filterEntries(q.filters ?? NO_FILTERS)) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
}

/**
 * The page URL for `q`. A range given always goes in: Explore's own default (24 hours,
 * explore-query.ts) is not this module's 1 hour, so leaving `1h` out would widen the link.
 */
export function exploreHref(project: string, q: Partial<ExploreState>): string {
  return `${projectHref(project, "explore")}${exploreSearch(q, true, q)}`;
}

/**
 * The scope of an analytics aggregate (#977, decision D3 of #963): what a count, cell or bar was
 * read over. `range`, `env` and `app` are the page's scope (empty env and app mean all); the rest
 * narrow it to the aggregate: an endpoint (`method` and its route template `path`, which Explore
 * matches exactly), a status filter (`500`, `4xx`), requests at or above `latency_min` ms, and a
 * time window (`from`/`to`, a chart bucket).
 */
export interface ExploreScope {
  range: QueryRange;
  env?: string;
  app?: string;
  method?: string;
  path?: string;
  status?: string;
  consumer_id?: string;
  latency_min?: number | null;
  from?: string;
  to?: string;
}

/**
 * Explore narrowed to the requests behind an aggregate (#977). The range always goes in (the
 * analytics pages default to a different range than Explore), then the window and the filters. A
 * latency bound is whole milliseconds, rounded down so the request it came from still matches.
 */
export function exploreHrefFor(project: string, s: ExploreScope): string {
  const lat = s.latency_min;
  const filters: ExploreFilters = {
    ...NO_FILTERS,
    env: s.env ?? "",
    app: s.app ?? "",
    method: (s.method ?? "").toUpperCase(),
    path: s.path ?? "",
    status: normalizeStatus(s.status ?? "") ?? "",
    consumer_id: s.consumer_id ?? "",
    latency_min: lat !== null && lat !== undefined && Number.isFinite(lat) && lat >= 0 ? Math.floor(lat) : null,
  };
  const w: ExploreWindow = s.from && s.to ? { from: s.from, to: s.to } : {};
  return `${projectHref(project, "explore")}${exploreSearch({ range: s.range, filters }, true, w)}`;
}

/**
 * Each chart bucket's requests in Explore (#977): the bucket as a time window, from its start to
 * the next bucket's (the last one as wide as the one before it). With fewer than two buckets their
 * width is unknown, so the links keep the whole range.
 */
export function bucketHrefs(project: string, s: ExploreScope, buckets: readonly { ts: string }[]): string[] {
  const starts = buckets.map((b) => Date.parse(b.ts));
  return starts.map((start, i) => {
    const end = i + 1 < starts.length ? starts[i + 1] : i > 0 ? start + (start - starts[i - 1]) : Number.NaN;
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return exploreHrefFor(project, s);
    return exploreHrefFor(project, { ...s, from: isoSecond(start), to: isoSecond(end) });
  });
}

/**
 * The Route Handler the browser polls: `GET /api/projects/{slug}/requests?range=&from=&to=&<filters>`,
 * the window being the zoom with its end pulled in to the jump point.
 */
export function requestsPath(project: string, q: Pick<ExploreState, "range"> & Partial<ExploreState>): string {
  return `/api/projects/${encodeURIComponent(project)}/requests${exploreSearch(q, true, logWindow(q))}`;
}

/** The timeline's Route Handler (#587): `GET /api/projects/{slug}/requests/timeline?range=&from=&to=&<filters>`, the zoom only. */
export function timelinePath(project: string, q: Pick<ExploreState, "range"> & Partial<ExploreState>): string {
  return `/api/projects/${encodeURIComponent(project)}/requests/timeline${exploreSearch(q, true, chartWindow(q))}`;
}

/**
 * The scope in words, times in `tz`: `the last 1 hour`; `the window from 10:02 to 10:14 UTC` when
 * zoomed; `…, up to 10:10 UTC` after a jump.
 */
export function scopeText(q: Pick<ExploreState, "range"> & ExploreWindow, tz: string): string {
  const base = q.from && q.to ? `the window from ${windowText(q.from, q.to, tz)}` : `the last ${RANGE_LABEL[q.range]}`;
  return q.at ? `${base}, up to ${instantText(q.at, tz)}` : base;
}

/**
 * A stable key for a row: its request id (unique per request), else its trace id, else its time and
 * position. A trace can hold more than one request row (an app calling itself), so the trace id
 * alone is not unique.
 */
export const rowKey = (r: Pick<RequestRow, "timestamp" | "trace_id"> & { id?: string }, i: number) => r.id || r.trace_id || `${r.timestamp}#${i}`;

/** The status class of a response code, for the chip: 4xx warn, 5xx error, the rest neutral. */
export function statusClass(code: number): "2xx" | "3xx" | "4xx" | "5xx" | "other" {
  if (code >= 600 || code < 100) return "other";
  if (code >= 500) return "5xx";
  if (code >= 400) return "4xx";
  if (code >= 300) return "3xx";
  if (code >= 200) return "2xx";
  return "other";
}

/** How a latency reads against the thresholds. */
export function latencyTone(ms: number): "ok" | "slow" | "frustrated" {
  if (ms > LATENCY_FRUSTRATED_MS) return "frustrated";
  if (ms > LATENCY_SLOW_MS) return "slow";
  return "ok";
}

/** A body size in bytes: `0 B`, `512 B`, `1.2 KB`, `14 KB`, `3.4 MB`. Unknown sizes read as a dash. */
export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return "–";
  if (n < 1000) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1000;
  let u = 0;
  while (v >= 999.5 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v < 9.95 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

/** Who made the request: the consumer's name, else its id, else null when it was anonymous. */
export function consumerOf(r: Pick<RequestRow, "consumer_id" | "consumer_name">): string | null {
  return (r.consumer_name ?? "").trim() || (r.consumer_id ?? "").trim() || null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/**
 * When a request happened, for the log's Time column (in `tz`, like every chart): the clock time to
 * the millisecond (`10:51:03` and `.214`), with the day in front (`Nov 5`) when it is not `now`'s day.
 * Unparseable times read as a dash.
 */
export function logTime(ts: string, now: number, tz: string): { day: string; clock: string; ms: string } {
  const t = Date.parse(ts);
  if (Number.isNaN(t)) return { day: "", clock: "–", ms: "" };
  const d = zonedParts(t, tz);
  return {
    day: sameDay(t, now, tz) ? "" : `${MONTHS[d.month]} ${d.day}`,
    clock: `${pad(d.hour)}:${pad(d.minute)}:${pad(d.second)}`,
    ms: `.${pad(d.millisecond, 3)}`,
  };
}

/**
 * An instant as Supabase's log table and its TimestampInfo card write it (dayjs `DD MMM YY
 * HH:mm:ss`): `19 Nov 26 14:58:13`, in `tz`. Built from parts, so the server and every browser
 * engine render the same text (no hydration mismatch).
 */
export function stampText(at: number, tz: string): string {
  const d = zonedParts(at, tz);
  return `${pad(d.day)} ${MONTHS[d.month]} ${pad(d.year % 100)} ${pad(d.hour)}:${pad(d.minute)}:${pad(d.second)}`;
}

/**
 * A bucket's span for the chart tooltip, in `tz`: `09 Dec 26, 03:30 – 03:45`; the end carries its
 * own day when it falls on another one (`09 Dec 26, 23:45 – 10 Dec 26, 00:00`).
 */
export function spanLabel(start: number, end: number, tz: string): string {
  const a = zonedParts(start, tz);
  const b = zonedParts(end, tz);
  const day = (d: typeof a) => `${pad(d.day)} ${MONTHS[d.month]} ${pad(d.year % 100)}`;
  const clock = (d: typeof a) => `${pad(d.hour)}:${pad(d.minute)}`;
  return `${day(a)}, ${clock(a)} – ${day(a) === day(b) ? "" : `${day(b)}, `}${clock(b)}`;
}

/**
 * How long ago `at` was at `now`, in dayjs' `fromNow` words (TimestampInfo's Relative row):
 * `a few seconds ago`, `11 minutes ago`, `an hour ago`, `3 days ago`; `in …` for the future.
 */
export function relativeText(at: number, now: number): string {
  const diff = now - at;
  const s = Math.abs(diff) / 1000;
  const round = Math.round;
  const words =
    s < 45 ? "a few seconds"
    : s < 90 ? "a minute"
    : s < 45 * 60 ? `${round(s / 60)} minutes`
    : s < 90 * 60 ? "an hour"
    : s < 22 * 3600 ? `${round(s / 3600)} hours`
    : s < 36 * 3600 ? "a day"
    : s < 26 * 86400 ? `${round(s / 86400)} days`
    : s < 45 * 86400 ? "a month"
    : s < 320 * 86400 ? `${round(s / (30 * 86400))} months`
    : s < 548 * 86400 ? "a year"
    : `${round(s / (365 * 86400))} years`;
  return diff < 0 ? `in ${words}` : `${words} ago`;
}

/**
 * The quick status filter behind a count in the timeline header: the log narrowed to one status
 * class (`4xx`, `5xx`, or `4xx,5xx` for every error), or back to all statuses when that filter is
 * already on. The other filters and the range stay; a zoom or jump point starts over.
 */
export function statusQuickHref(project: string, q: ExploreState, status: string): { href: string; active: boolean } {
  const active = q.filters.status === status;
  return { href: exploreHref(project, { range: q.range, filters: { ...q.filters, status: active ? "" : status } }), active };
}

/** True when the SDK sampled the request out: a base record without headers or bodies. */
export const isSampledOut = (r: Pick<RequestRow, "sampled">) => r.sampled === false;

/**
 * The rows to render for a viewport: `start` (inclusive) to `end` (exclusive), padded by
 * `overscan` on both sides and clamped to `count`. Before layout (`viewport` 0) it renders one
 * screen's worth from the top, so the server's first paint already has rows.
 */
export function visibleWindow(
  scrollTop: number,
  viewport: number,
  count: number,
  rowHeight = ROW_HEIGHT,
  overscan = OVERSCAN,
): { start: number; end: number } {
  if (count <= 0) return { start: 0, end: 0 };
  const height = viewport > 0 ? viewport : 20 * rowHeight;
  const top = Math.max(0, scrollTop);
  const end = Math.min(count, Math.ceil((top + height) / rowHeight) + overscan);
  const start = Math.min(Math.max(0, Math.floor(top / rowHeight) - overscan), end);
  return { start, end };
}

/**
 * The row index a key moves focus to from `current`, or null for keys the log leaves alone (so
 * ⌘K, Tab and the rest keep working). `page` is how many rows fit in the viewport.
 */
export function moveFocus(key: string, current: number, count: number, page: number): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  const step = Math.max(1, page - 1);
  switch (key) {
    case "ArrowDown":
      return Math.min(last, current + 1);
    case "ArrowUp":
      return Math.max(0, current - 1);
    case "PageDown":
      return Math.min(last, current + step);
    case "PageUp":
      return Math.max(0, current - step);
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return null;
  }
}

/** One poll of the Route Handler, as the log cares: the rows and the cursor of the older ones ("" when none). */
export type LogPoll = { kind: "rows"; rows: RequestRow[]; older: string } | { kind: "expired"; next: string } | { kind: "error"; code: string };

/** Reads the Route Handler's answer (`{ok: true, requests, next_cursor?}` or `{ok: false, code, next?}`). */
export function logPoll(status: number, body: unknown): LogPoll {
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (b.ok === true) return { kind: "rows", rows: Array.isArray(b.requests) ? (b.requests as RequestRow[]) : [], older: typeof b.next_cursor === "string" ? b.next_cursor : "" };
  const code = typeof b.code === "string" ? b.code : status >= 500 ? "unavailable" : "network_error";
  if (status === 401 && code === "session_expired") return { kind: "expired", next: typeof b.next === "string" ? b.next : "/sign-in" };
  return { kind: "error", code };
}

// Older pages ------------------------------------------------------------------------------
//
// The log shows the newest LOG_LIMIT rows; Older walks back past them with the API's keyset
// cursor, kept in the URL as a trail (`?cursor=c1.c2`, lib/pagination) so Newer can step back.
// The trail is not part of ExploreState: every other link (range, filters, the timeline's zoom and
// jump) is built from the state and so starts again on the newest page. Live polling runs on the
// newest page only; an older page is a fixed slice of the past.

/**
 * Newer, Older and Newest of the log: `trail` is the cursors walked to reach this page, `older` the
 * API's next_cursor for this page's rows ("" on the oldest page). `page` is 1 on the newest page.
 */
export function logPages(project: string, q: ExploreState, trail: readonly string[], older: string) {
  const href = exploreHref(project, q);
  const i = href.indexOf("?");
  const params = Object.fromEntries(new URLSearchParams(i < 0 ? "" : href.slice(i + 1)));
  if (trail.length) params[TRAIL_PARAM] = trail.join(".");
  return trailHrefs(href.slice(0, i < 0 ? undefined : i), params, older);
}

/**
 * The log's caption: which requests it lists. The newest page says how many (at most LOG_LIMIT);
 * an older page says which, counting from the newest (every page before it was full), and that it
 * is not live.
 */
export function logCaption(q: ExploreState, page: number, count: number, filtered: boolean, tz: string): string {
  const where = `${scopeText(q, tz)}${filtered ? " matching the filters" : ""}`;
  if (page <= 1) return `The newest ${count === 1 ? "request" : `${count} requests`} in ${where}, newest first.`;
  const from = (page - 1) * LOG_LIMIT + 1;
  const n = (v: number) => new Intl.NumberFormat("en-US").format(v);
  return `Requests ${n(from)}–${n(from + count - 1)} from the newest in ${where}, newest first. Live updates run on the newest page only.`;
}

export const LOG_LOAD_FAILED = "We couldn’t load requests just now.";
export const LOG_POLL_FAILED = "Couldn’t refresh the log. These are the last rows we read; we keep trying.";
