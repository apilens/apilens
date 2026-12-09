// Logs (ADR 0025): the application logs of a window, newest first. Pure helpers (URL state, the
// API parameters, level labels), unit-tested in logs.test.ts.
import type { LogLevel, LogRow, LogsFilter, QueryRange } from "./identity";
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

/** The list's URL state: range, environment, a text search, a lowest level and the page. */
export interface LogsQuery {
  range: QueryRange;
  env: string;
  /** Text in the message, the template or an attribute value, ignoring case. */
  q: string;
  /** The lowest level listed; empty lists every level. */
  level: LogLevelKey | "";
  /** `next_cursor` of the page before; empty is the newest page. */
  cursor: string;
}

const NO_QUERY: LogsQuery = { range: DEFAULT_LOG_RANGE, env: "", q: "", level: "", cursor: "" };

export function parseLogsQuery(raw: Raw): LogsQuery {
  const range = one(raw.range);
  const level = one(raw.level).toLowerCase();
  return {
    range: (LOG_RANGES as readonly string[]).includes(range) ? (range as QueryRange) : DEFAULT_LOG_RANGE,
    env: one(raw.env).slice(0, 64),
    q: [...one(raw.q).trim()].slice(0, LOG_SEARCH_MAX).join("").trim(),
    level: (LOG_LEVELS as readonly string[]).includes(level) ? (level as LogLevelKey) : "",
    cursor: one(raw.cursor).slice(0, 256),
  };
}

/** Whether `q` narrows the list beyond the range and environment. */
export const logsSearched = (q: LogsQuery): boolean => q.q !== "" || q.level !== "";

/** `q` as `GET /logs` takes it. */
export function logsParams(q: LogsQuery): LogsFilter & { cursor?: string } {
  return {
    range: q.range,
    ...(q.env ? { env: q.env } : {}),
    ...(q.q ? { q: q.q } : {}),
    ...(q.level ? { filter: [`level:gte:${q.level}`] } : {}),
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
  if (q.cursor) p.push(["cursor", q.cursor]);
  return p;
}

/**
 * The Logs list with `change` applied to `q`. Any change but the page itself starts again from the
 * newest page, since a cursor belongs to the filter it was read under.
 */
export function logsHref(project: string, q: Partial<LogsQuery> = {}, change: Partial<LogsQuery> = {}): string {
  const next = { ...NO_QUERY, ...q, ...change };
  if (!("cursor" in change)) next.cursor = "";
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
