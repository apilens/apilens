// Explore's request panel and power features (#1053): which section a request opens on (the
// failure first, #988), the error summary, row navigation and
// multi-select, the CSV/JSON export of loaded rows, and the time windows the field menus offer.
// Pure helpers, unit-tested in explore-detail.test.ts.
import { isoSecond } from "./explore-timeline";
import { reasonPhrase, statusText } from "./http-status";
import type { RequestDetail, RequestRow } from "./identity";

/** The Overview section a request opens on: the failure first (#988), else the summary. */
export type LeadSection = "validation" | "exception" | "response" | "summary";

/**
 * Validation when the app reported validation errors, else the Exception when one was captured,
 * else the Response body for a status of 400 or more with a body, else the summary.
 */
export function leadSection(r: Pick<RequestDetail, "status_code" | "validation_errors" | "response_body">, hasException: boolean): LeadSection {
  if ((r.validation_errors ?? []).length) return "validation";
  if (hasException) return "exception";
  if (r.status_code >= 400 && r.response_body.trim()) return "response";
  return "summary";
}

/** The most of a response body the error summary shows before "Show more". */
export const SUMMARY_BODY_CHARS = 300;

/**
 * The Error block on top of Overview for a status of 400 or more: the reason phrase, the first
 * validation message or the exception's type and message, and the start of the response body.
 * Null below 400.
 */
export function errorSummary(
  r: Pick<RequestDetail, "status_code" | "validation_errors" | "response_body">,
  exc: { type?: string; message?: string } | null,
): { title: string; detail: string; body: string; more: boolean } | null {
  if (r.status_code < 400) return null;
  const first = (r.validation_errors ?? [])[0];
  const detail = first ? `${first.loc}: ${first.msg}` : exc ? [exc.type, exc.message].filter(Boolean).join(": ") : "";
  const body = r.response_body.trim();
  return { title: statusText(r.status_code), detail, body: body.slice(0, SUMMARY_BODY_CHARS), more: body.length > SUMMARY_BODY_CHARS };
}

/** The query string of a raw URL as name/value pairs, decoded. */
export function queryPairs(rawPath: string): [string, string][] {
  const i = rawPath.indexOf("?");
  if (i < 0) return [];
  return [...new URLSearchParams(rawPath.slice(i + 1)).entries()];
}

/** The id `delta` rows from `id` in the loaded rows (clamped), or null when `id` is not among them. */
export function neighborId(rows: readonly Pick<RequestRow, "id">[], id: string, delta: number): string | null {
  const i = rows.findIndex((r) => r.id === id);
  if (i < 0) return null;
  const j = Math.max(0, Math.min(rows.length - 1, i + delta));
  return rows[j].id ?? null;
}

/** The keys from `a` to `b` (either order) in `keys`: a Shift-click or Shift+arrow selection. */
export function rangeKeys(keys: readonly string[], a: string, b: string): string[] {
  const i = keys.indexOf(a);
  const j = keys.indexOf(b);
  if (i < 0 || j < 0) return j >= 0 ? [b] : [];
  return keys.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** A window of `minutes` either side of an instant: "Show it in the list" opens around the request. */
export function windowAround(at: string, minutes: number): { from: string; to: string } | null {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  return { from: isoSecond(t - minutes * 60_000), to: isoSecond(t + minutes * 60_000) };
}

/** The minute or hour holding an instant (Same minute / Same hour in a time's menu), UTC-aligned. */
export function sameWindow(at: string, unit: "minute" | "hour"): { from: string; to: string } | null {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  const size = unit === "minute" ? 60_000 : 3_600_000;
  const start = Math.floor(t / size) * size;
  return { from: isoSecond(start), to: isoSecond(start + size) };
}

/** The columns of an export, in order. */
export const EXPORT_COLUMNS = [
  "timestamp",
  "method",
  "path",
  "raw_path",
  "status_code",
  "response_time_ms",
  "request_size",
  "response_size",
  "environment",
  "app_id",
  "consumer_id",
  "consumer_name",
  "consumer_group",
  "ip_address",
  "trace_id",
  "id",
] as const satisfies readonly (keyof RequestRow)[];

/** A CSV field, quoted when it holds a comma, quote or line break, and guarded against spreadsheet formulas. */
export function csvField(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Rows as CSV (RFC 4180, CRLF), a header line first. */
export function toCsv(rows: readonly RequestRow[]): string {
  const lines = [EXPORT_COLUMNS.join(",")];
  for (const r of rows) lines.push(EXPORT_COLUMNS.map((c) => csvField(r[c])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** Rows as pretty JSON, only the exported columns. */
export function toJson(rows: readonly RequestRow[]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(EXPORT_COLUMNS.map((c) => [c, r[c] ?? null]))),
    null,
    2,
  );
}

/** An export's file name: `apilens-shop-requests-1h-20261105T101500Z.csv`. */
export function exportFileName(project: string, range: string, now: number, ext: "csv" | "json", what: "requests" | "traces" | "dependencies" = "requests"): string {
  const stamp = new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(/[-:]/g, "");
  const safe = (s: string) => s.replaceAll(/[^A-Za-z0-9_.-]+/g, "-").replaceAll(/^-+|-+$/g, "");
  return `apilens-${safe(project)}-${what}-${safe(range)}-${stamp}.${ext}`;
}

/** The row limits the export dialog offers. */
export const EXPORT_LIMITS = [100, 500, 1000, 10_000] as const;

/** A status code with its reason, for the panel's badge. */
export const badgeText = (code: number) => (reasonPhrase(code) ? statusText(code) : String(code));
