// The trace drawer of the Traces list: which trace it shows, as the list's URL. The list keeps its
// own filters; `trace`, `start` and `span` beside them name the open trace exactly as the trace's
// own page names it (`/traces/<id>?start=…&span=…`), so either link opens the same thing. Pure
// helpers, unit-tested in trace-drawer.test.ts. No React and no server imports.
import { type TraceLinkState, isTraceId, parseTraceLink } from "./trace";

/** The trace open in the drawer, and what its page link would carry. */
export interface OpenTrace extends TraceLinkState {
  traceId: string;
}

/** The list URL's parameters that belong to the drawer, not to the list. */
export const DRAWER_PARAMS = ["trace", "start", "span"] as const;

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** The open trace of a list URL's parameters; null when none is open or its id is not a trace id. */
export function parseOpenTrace(params: SearchParams, now = Date.now()): OpenTrace | null {
  const traceId = first(params.trace);
  if (!isTraceId(traceId)) return null;
  return { traceId, ...parseTraceLink(params, now) };
}

/** The list's own search string (`a=1&b=2`, no `?`): the drawer's parameters left out. */
export function listSearch(search: string): string {
  const p = new URLSearchParams(search);
  for (const k of DRAWER_PARAMS) p.delete(k);
  return p.toString();
}

/**
 * `href` (a path with its search, as `location.pathname + location.search`) with `open` in the
 * drawer, or with the drawer closed for null. The list's own parameters keep their order.
 */
export function withOpenTrace(href: string, open: OpenTrace | null): string {
  const at = href.indexOf("?");
  const path = at < 0 ? href : href.slice(0, at);
  const p = new URLSearchParams(listSearch(at < 0 ? "" : href.slice(at + 1)));
  if (open) {
    p.set("trace", open.traceId);
    if (open.start) p.set("start", open.start);
    if (open.span) p.set("span", open.span);
  }
  const search = p.toString();
  return search ? `${path}?${search}` : path;
}

/**
 * The trace a trace page link opens (`…/traces/<id>?start=…&span=…`, as `rowHref` builds it), so
 * the drawer opens a row exactly as its link would; null for any other link.
 */
export function openTraceOf(href: string, now = Date.now()): OpenTrace | null {
  const at = href.indexOf("?");
  const path = at < 0 ? href : href.slice(0, at);
  const traceId = path.slice(path.lastIndexOf("/") + 1);
  if (!isTraceId(traceId) || !/\/traces\/[^/]+$/.test(path)) return null;
  const p = new URLSearchParams(at < 0 ? "" : href.slice(at + 1));
  return { traceId, ...parseTraceLink({ start: p.get("start") ?? undefined, span: p.get("span") ?? undefined }, now) };
}

/** A click that opens the drawer: the main button and no modifier. Cmd/Ctrl/Shift/Alt and middle clicks keep the link's own way. */
export function isPlainClick(e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented?: boolean }): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.defaultPrevented;
}

/** The trace `delta` rows from `traceId` in `list`; null at either end, or when it is not in the list. */
export function neighborTrace<T extends { traceId: string }>(list: readonly T[], traceId: string, delta: number): T | null {
  const i = list.findIndex((t) => t.traceId === traceId);
  if (i < 0) return null;
  return list[i + delta] ?? null;
}
