// Project settings → Inbound filters: request records the ingest edge drops before storing or
// counting them (`GET|PUT /projects/{slug}/inbound-filters`). The editor's checks on each path and
// IP, the filters as the API wants them, the tiles of the last 7 days and the sentences shown for
// the server's error codes. The server stays the authority; these checks only spare a round trip.
// Pure; safe in Client Components and Server Actions alike.
import type { InboundFilteredCounts, InboundFilters, PutInboundFiltersRequest } from "./identity";
import { projectHref } from "./routes";

/** The section of project settings that edits the filters. */
export const INBOUND_FILTERS_SECTION = "inbound-filters";

/** `/project/<project>/settings/inbound-filters`. */
export function inboundFiltersPath(project: string): string {
  return projectHref(project, "settings", INBOUND_FILTERS_SECTION);
}

/** Most entries per custom list (`maxItems`, `inboundfilters.MaxRules`). */
export const MAX_RULES = 50;
/** Longest path pattern, in characters (`inboundfilters.MaxPathLen`). */
export const MAX_PATH_CHARS = 200;

/** How long until the ingest edges apply saved filters: the app cache TTL (`ingest.app_cache_ttl`). */
export const APPLIES_WITHIN = "60 s";

export type ToggleKey = "health_checks" | "bots" | "localhost";
export type ListKey = "paths" | "ips";

/** The built-in filters, in the order the page shows them. */
export const TOGGLES: readonly { key: ToggleKey; title: string; help: string }[] = [
  { key: "health_checks", title: "Health checks", help: "/health, /healthz, /ready, /ping and the like." },
  { key: "bots", title: "Bots and crawlers", help: "Search engines and uptime monitors, by user agent." },
  { key: "localhost", title: "Localhost", help: "Requests from 127.0.0.1 and ::1." },
];

/** The custom lists, in the order the page shows them. */
export const LISTS: readonly { key: ListKey; title: string; help: string; placeholder: string; noun: string }[] = [
  { key: "paths", title: "Paths", help: "Glob patterns, like /internal/*.", placeholder: "e.g. /internal/*", noun: "path" },
  { key: "ips", title: "IP addresses", help: "IPs or CIDR ranges.", placeholder: "e.g. 10.0.0.0/8", noun: "IP address" },
];

/** The filters a project uses before it saves any (the API's defaults). */
export const DEFAULT_FILTERS: PutInboundFiltersRequest = { health_checks: true, bots: true, localhost: false, paths: [], ips: [] };

/** The saveable filters of a response from the API. */
export function filtersOf(f: InboundFilters | null | undefined): PutInboundFiltersRequest {
  if (!f) return { ...DEFAULT_FILTERS, paths: [], ips: [] };
  return { health_checks: f.health_checks, bots: f.bots, localhost: f.localhost, paths: [...(f.paths ?? [])], ips: [...(f.ips ?? [])] };
}

/** Whether two filter sets save the same thing. */
export function sameFilters(a: PutInboundFiltersRequest, b: PutInboundFiltersRequest): boolean {
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
  return a.health_checks === b.health_checks && a.bots === b.bots && a.localhost === b.localhost && same(a.paths, b.paths) && same(a.ips, b.ips);
}

/** Why a (trimmed, non-empty) path pattern cannot be saved, or null when it can. */
export function pathError(p: string): string | null {
  if (p.length > MAX_PATH_CHARS) return `Keep paths to ${MAX_PATH_CHARS} characters or fewer.`;
  if (!p.startsWith("/")) return "Paths start with /.";
  if (/[\s?#]/.test(p)) return "Leave out spaces, query strings and fragments.";
  if (p.includes("***")) return "Use * within a segment or ** across segments.";
  return null;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isIPv6(s: string): boolean {
  if (!/^[0-9a-fA-F:.]+$/.test(s) || !s.includes(":")) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const parts = halves.flatMap(groups);
  const last = parts[parts.length - 1];
  const v4 = last !== undefined && last.includes(".");
  if (v4 && !IPV4.test(last)) return false;
  const hex = v4 ? parts.slice(0, -1) : parts;
  if (!hex.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return false;
  const count = hex.length + (v4 ? 2 : 0);
  return halves.length === 2 ? count < 8 : count === 8;
}

/** Why a (trimmed, non-empty) IP or CIDR range cannot be saved, or null when it can. */
export function ipError(s: string): string | null {
  const bad = "Enter an IP address or a CIDR range, like 10.0.0.0/8.";
  const [addr, bits, extra] = s.split("/");
  if (extra !== undefined || !addr) return bad;
  const v4 = IPV4.test(addr);
  if (!v4 && !isIPv6(addr)) return bad;
  if (bits !== undefined) {
    if (!/^\d{1,3}$/.test(bits) || Number(bits) > (v4 ? 32 : 128)) return bad;
  }
  return null;
}

/** The check of one list's entries. */
export function entryError(key: ListKey, value: string): string | null {
  return key === "paths" ? pathError(value) : ipError(value);
}

/**
 * One list as the API wants it (trimmed, blanks and repeats dropped), or the first entry's error by
 * index: an invalid entry, or one over {@link MAX_RULES}.
 */
export function checkList(key: ListKey, rows: readonly string[]): { ok: true; list: string[] } | { ok: false; index: number; error: string } {
  const list: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const v = (rows[i] ?? "").trim();
    if (v === "" || list.includes(v)) continue;
    const err = list.length >= MAX_RULES ? `At most ${MAX_RULES} entries per list.` : entryError(key, v);
    if (err) return { ok: false, index: i, error: err };
    list.push(v);
  }
  return { ok: true, list };
}

/** The error of a new entry added to `rows`, or null when it can be added. */
export function addError(key: ListKey, rows: readonly string[], value: string): string | null {
  const v = value.trim();
  if (rows.includes(v)) return "Already in this list.";
  if (rows.length >= MAX_RULES) return `At most ${MAX_RULES} entries per list.`;
  return entryError(key, v);
}

/** Checks a body a Server Action received against the API's rules. */
export function checkFilters(value: unknown): { ok: true; filters: PutInboundFiltersRequest } | { ok: false; error: string } {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const out: PutInboundFiltersRequest = { ...DEFAULT_FILTERS, paths: [], ips: [] };
  for (const { key } of TOGGLES) {
    if (typeof v[key] !== "boolean") return { ok: false, error: inboundFiltersError("invalid_request") };
    out[key] = v[key] as boolean;
  }
  for (const { key } of LISTS) {
    const list = v[key] ?? [];
    if (!Array.isArray(list) || list.length > MAX_RULES * 4 || list.some((p) => typeof p !== "string")) {
      return { ok: false, error: inboundFiltersError("invalid_request") };
    }
    const checked = checkList(key, list as string[]);
    if (!checked.ok) return { ok: false, error: inboundFiltersError("invalid_request") };
    out[key] = checked.list;
  }
  return { ok: true, filters: out };
}

/**
 * The entry a server `invalid_request` detail names ("paths[1]: must start with /"), as an index
 * into the saved (trimmed, blank-free) list.
 */
export function rowOfDetail(detail: string | undefined): { key: ListKey; index: number; reason: string } | null {
  const m = /^(paths|ips)\[(\d+)\]: (.+)$/.exec(detail ?? "");
  return m ? { key: m[1] as ListKey, index: Number(m[2]), reason: m[3] as string } : null;
}

/** One tile of the "Filtered, last 7 days" card. */
export interface FilteredTile {
  label: string;
  value: number;
}

/** The three tiles: health checks, bots, and custom (paths + IPs + localhost). Null without counters. */
export function filteredTiles(f: InboundFilteredCounts | null | undefined): FilteredTile[] | null {
  if (!f) return null;
  return [
    { label: "Health checks", value: f.health_checks },
    { label: "Bots", value: f.bots },
    { label: "Custom", value: f.paths + f.ips + f.localhost },
  ];
}

/** The sentence the page shows for an API error `code`. */
export function inboundFiltersError(code: string): string {
  switch (code) {
    case "invalid_request":
    case "validation_failed":
    case "bad_request":
      return "Some entries weren’t accepted. Fix the highlighted ones and try again.";
    case "forbidden":
      return "You can’t change this project’s inbound filters. Ask a project admin.";
    case "not_found":
      return "This project no longer exists, or you’re no longer a member of it.";
    case "authz_unavailable":
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach apiLens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}
