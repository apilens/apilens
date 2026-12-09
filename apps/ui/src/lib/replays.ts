// Session replay (ADR 0020): the list of recordings and the player. Pure helpers (URL state,
// labels, formats, the timeline's marks), unit-tested in replays.test.ts.
import type { QueryRange, RumReplay, RumReplayEvent, RumReplayMatch } from "./identity";
import { projectHref } from "./routes";
import { DEFAULT_RUM_RANGE, RUM_RANGES, type RumQuery } from "./rum";

type Raw = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** The console levels a recording can be searched by (ADR 0024), the loudest first. */
export const REPLAY_CONSOLE_LEVELS = ["error", "warn", "info", "log", "debug"] as const;
export type ReplayConsoleLevel = (typeof REPLAY_CONSOLE_LEVELS)[number];

/** The longest search the API takes, and the shortest it does not refuse. */
export const REPLAY_SEARCH_MAX = 100;
export const REPLAY_SEARCH_MIN = 2;

/**
 * The list's URL state: a range, an environment, and the search inside the recordings (ADR 0024):
 * what was clicked, what the console printed, and at which level.
 */
export interface ReplaysQuery extends RumQuery {
  click: string;
  console: string;
  level: ReplayConsoleLevel | "";
}

const NO_QUERY: ReplaysQuery = { range: DEFAULT_RUM_RANGE, env: "", click: "", console: "", level: "" };

/** A search term as the API takes it: trimmed, cut to the limit; one too short to search is dropped. */
function term(v: string): string {
  const t = [...v.trim()].slice(0, REPLAY_SEARCH_MAX).join("").trim();
  return [...t].length < REPLAY_SEARCH_MIN ? "" : t;
}

export function parseReplaysQuery(raw: Raw): ReplaysQuery {
  const range = one(raw.range);
  const level = one(raw.level);
  return {
    range: (RUM_RANGES as readonly string[]).includes(range) ? (range as QueryRange) : DEFAULT_RUM_RANGE,
    env: one(raw.env).slice(0, 64),
    click: term(one(raw.click)),
    console: term(one(raw.console)),
    level: (REPLAY_CONSOLE_LEVELS as readonly string[]).includes(level) ? (level as ReplayConsoleLevel) : "",
  };
}

/** Whether `q` searches inside the recordings. */
export const replaysSearched = (q: ReplaysQuery): boolean => q.click !== "" || q.console !== "" || q.level !== "";

/** The search of `q` as `GET /rum/replays` takes it. */
export function replaysSearchParams(q: ReplaysQuery): { click?: string; console?: string; console_level?: string } {
  return { ...(q.click ? { click: q.click } : {}), ...(q.console ? { console: q.console } : {}), ...(q.level ? { console_level: q.level } : {}) };
}

/** The list's URL state as query pairs, defaults left out: also the hidden fields of its search form. */
export function replaysParams(q: ReplaysQuery): [string, string][] {
  const p: [string, string][] = [];
  if (q.range !== DEFAULT_RUM_RANGE) p.push(["range", q.range]);
  if (q.env) p.push(["env", q.env]);
  if (q.click) p.push(["click", q.click]);
  if (q.console) p.push(["console", q.console]);
  if (q.level) p.push(["level", q.level]);
  return p;
}

/** The Session replay list with `change` applied to `q`. */
export function replaysHref(project: string, q: Partial<ReplaysQuery> = {}, change: Partial<ReplaysQuery> = {}): string {
  const s = new URLSearchParams(replaysParams({ ...NO_QUERY, ...q, ...change })).toString();
  return `${projectHref(project, "replays")}${s ? `?${s}` : ""}`;
}

/** How long before a match the player opens, so the reader sees what led to it. */
export const REPLAY_MATCH_LEAD_MS = 2000;

/** Where to open the player for a match: a little before it. */
export const matchStartMs = (m: Pick<RumReplayMatch, "offset_ms">): number => Math.max(0, Math.floor(m.offset_ms) - REPLAY_MATCH_LEAD_MS);

/** The player's `?t=`: milliseconds from the start of the recording; 0 for anything else. */
export function parseReplayStart(raw: string | string[] | undefined): number {
  const v = one(raw);
  const n = /^\d{1,9}$/.test(v) ? Number(v) : 0;
  return Number.isFinite(n) ? n : 0;
}

/** What a match says in the list: `Clicked` or `Console error`, then what and where. */
export function matchLabel(m: RumReplayMatch): { lead: string; what: string; quote: string } {
  if (m.kind === "click") return { lead: "Clicked", what: m.target ?? "", quote: m.text ?? "" };
  return { lead: `Console ${m.level || "log"}`, what: "", quote: m.text ?? "" };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whether `id` can name a recording: a RUM session id. */
export const isSessionId = (id: string): boolean => UUID.test(id);

/** One recording's player page, opened `startMs` into the recording when given. */
export function replayHref(project: string, sessionId: string, startMs = 0): string {
  const href = projectHref(project, "replays", sessionId.toLowerCase());
  return startMs > 0 ? `${href}?t=${Math.floor(startMs)}` : href;
}

/** Where the player reads a recording's recorder events from segment `from` on (the console's own route). */
export function replaySegmentsPath(project: string, sessionId: string, from: number): string {
  return `/api/projects/${encodeURIComponent(project)}/replays/${encodeURIComponent(sessionId.toLowerCase())}/segments?from=${Math.max(0, Math.floor(from))}`;
}

/** A recorder event as the player needs it: when it happened. The rest belongs to the recorder. */
export interface RecorderEvent {
  type: number;
  timestamp: number;
  data: unknown;
}

/**
 * The recorder events of a page of segments, in order, and the segment to ask for after them.
 * Anything that is not a recorder event (no numeric type and timestamp) is left out: the player
 * would throw on it.
 */
export function pageEvents(segments: readonly { segment_id: number; events: unknown[] }[], from: number): { events: RecorderEvent[]; next: number } {
  const events: RecorderEvent[] = [];
  let next = from;
  for (const s of [...segments].sort((a, b) => a.segment_id - b.segment_id)) {
    for (const e of Array.isArray(s.events) ? s.events : []) {
      const ev = e as Partial<RecorderEvent> | null;
      if (ev && typeof ev.type === "number" && typeof ev.timestamp === "number") events.push(ev as RecorderEvent);
    }
    next = Math.max(next, s.segment_id + 1);
  }
  return { events, next };
}

/** A length of time as a player shows it: `0:07`, `12:05`, `1:02:03`. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export const REPLAY_TYPE_LABEL: Record<RumReplay["replay_type"], string> = { session: "Whole session", buffer: "Around an error" };
export const REPLAY_TYPE_HINT: Record<RumReplay["replay_type"], string> = {
  session: "Recorded from the start of the session",
  buffer: "Kept because an error happened: it starts one to two minutes before the error",
};

/** Who was recorded, as far as the reduced User-Agent says: `Chrome 131 · macOS · desktop`. */
export function replayClient(r: Pick<RumReplay, "browser_name" | "browser_version" | "os_name" | "device_type">): string {
  const browser = [r.browser_name, r.browser_version].filter(Boolean).join(" ");
  return [browser, r.os_name, r.device_type].filter(Boolean).join(" · ");
}

/** Whether a call of the session failed: no response, or a 4xx or 5xx status. */
export const callFailed = (e: Pick<RumReplayEvent, "status_code">): boolean => !e.status_code || e.status_code >= 400;

/** What one session event is called on the timeline. */
export function eventTitle(e: RumReplayEvent): string {
  if (e.type === "view") return e.view_path || e.view_name || "/";
  if (e.type === "error") return [e.error_type, e.message].filter(Boolean).join(": ") || "Error";
  return `${e.method || "GET"} ${e.url_path || "/"}`;
}

/** How a session event is marked: a page view, a call that worked, a call that failed, or an error. */
export type ReplayMarkKind = "view" | "call" | "failed" | "error";
export function eventKind(e: RumReplayEvent): ReplayMarkKind {
  if (e.type === "view") return "view";
  if (e.type === "error") return "error";
  return callFailed(e) ? "failed" : "call";
}

/** One session event placed on the recording's time axis. */
export interface ReplayMark {
  /** Position in the session's events. */
  index: number;
  kind: ReplayMarkKind;
  /** Milliseconds from the start of the recording; negative when the event came before it. */
  offsetMs: number;
  /** Whether the recording covers the moment of the event. */
  inside: boolean;
}

/** How far past the recording's last event a session event still counts as its end: the browser reports an event a moment before the recorder's next flush. */
const REPLAY_END_SLACK_MS = 2000;

/**
 * Where each session event falls in a recording that runs from `startedAt` to `endedAt`. A buffer
 * recording begins minutes into its session, so some events come before it: they are listed but
 * cannot be seeked to. Two events are pulled onto the recording: the page view that was open when
 * it started is its first moment, and an event just past its last recorder event is its end.
 */
export function replayMarks(events: readonly RumReplayEvent[], startedAt: string, endedAt: string): ReplayMark[] {
  const start = Date.parse(startedAt);
  const length = Math.max(0, Date.parse(endedAt) - start);
  let opening = -1;
  events.forEach((e, i) => {
    if (e.type === "view" && Date.parse(e.timestamp) <= start) opening = i;
  });
  return events.map((e, index) => {
    let offsetMs = Date.parse(e.timestamp) - start;
    if (index === opening) offsetMs = 0;
    else if (offsetMs > length && offsetMs <= length + REPLAY_END_SLACK_MS) offsetMs = length;
    return { index, kind: eventKind(e), offsetMs, inside: offsetMs >= 0 && offsetMs <= length };
  });
}

/** The last event at or before `timeMs` of the recording: the one the timeline highlights; -1 before the first. */
export function currentMark(marks: readonly ReplayMark[], timeMs: number): number {
  let at = -1;
  for (const m of marks) {
    if (m.offsetMs <= timeMs) at = m.index;
    else break;
  }
  return at;
}

// What the recorder's stream carries besides the DOM (ADR 0022): custom events (type 5) the SDK
// writes for clicks, console output and the details of listed calls.
const CUSTOM_EVENT = 5;
export const CLICK_TAG = "apilens.click";
export const CONSOLE_TAG = "apilens.console";
export const NETWORK_TAG = "apilens.network";
export const OPTIONS_TAG = "apilens.options";
// The recorder's own event for a click: an incremental snapshot (3) of a mouse interaction (2) of type click (2).
const INCREMENTAL_EVENT = 3;
const MOUSE_INTERACTION = 2;
const POINTER_CLICK = 2;

/** One click of the person: the control it landed on. Text and label only where the recording shows text. */
export interface ReplayClick {
  /** Epoch milliseconds. */
  at: number;
  /** Empty for a click only the recorder saw: its place on the page is all that is known. */
  selector: string;
  tag: string;
  /** Where on the recorded page, in its pixels, for a click only the recorder saw. */
  x?: number;
  y?: number;
  label?: string;
  text?: string;
  role?: string;
  testid?: string;
}

export const CONSOLE_LEVELS = ["log", "info", "warn", "error", "debug"] as const;
export type ConsoleLevel = (typeof CONSOLE_LEVELS)[number];
/** One line the page wrote to the console. */
export interface ReplayConsoleLine {
  at: number;
  level: ConsoleLevel;
  message: string;
}

/** One side of a recorded call. */
export interface ReplayNetworkPart {
  headers: Record<string, string>;
  body?: string;
  /** Characters of the body before it was cut. */
  size?: number;
  truncated?: boolean;
}
/** A call whose headers and bodies the app asked to record. */
export interface ReplayNetworkCall {
  /** Epoch milliseconds the call started at. */
  at: number;
  method: string;
  /** Origin and path. */
  url: string;
  /** 0 when the call got no response. */
  status: number;
  durationMs: number;
  request: ReplayNetworkPart;
  response: ReplayNetworkPart;
}

/** How the SDK recorded the page: what it replaced before anything left the browser. */
export interface ReplayPrivacy {
  /** Every text is asterisks. */
  maskAllText: boolean;
  /** Every input value is asterisks. */
  maskAllInputs: boolean;
  /** Images, video, SVG and frames are empty boxes. */
  blockAllMedia: boolean;
}

export interface ReplayExtras {
  clicks: ReplayClick[];
  /** Clicks as the recorder saw them: a place on the page, no control. Recordings made before the SDK named clicks have only these. */
  pointer: ReplayClick[];
  console: ReplayConsoleLine[];
  network: ReplayNetworkCall[];
  /** Absent in recordings made before the SDK wrote it. */
  privacy?: ReplayPrivacy;
}
export const NO_EXTRAS: ReplayExtras = { clicks: [], pointer: [], console: [], network: [] };

const str = (v: unknown, max = 2000): string => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function networkPart(v: unknown): ReplayNetworkPart {
  const p = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const headers: Record<string, string> = {};
  if (p.headers && typeof p.headers === "object") {
    for (const [k, val] of Object.entries(p.headers as Record<string, unknown>)) if (typeof val === "string") headers[k] = val;
  }
  const part: ReplayNetworkPart = { headers };
  if (typeof p.body === "string") part.body = p.body;
  if (typeof p.size === "number") part.size = p.size;
  if (p.truncated === true) part.truncated = true;
  return part;
}

/**
 * The clicks, console lines and call details among recorder events, each in time order. A payload
 * that is not what the SDK writes is left out: the stream is whatever a browser sent.
 */
export function replayExtras(events: readonly RecorderEvent[]): ReplayExtras {
  const out: ReplayExtras = { clicks: [], pointer: [], console: [], network: [] };
  for (const e of events) {
    if (!e.data || typeof e.data !== "object") continue;
    if (e.type === INCREMENTAL_EVENT) {
      const d = e.data as { source?: unknown; type?: unknown; x?: unknown; y?: unknown };
      if (d.source === MOUSE_INTERACTION && d.type === POINTER_CLICK) out.pointer.push({ at: e.timestamp, selector: "", tag: "", x: Math.round(num(d.x)), y: Math.round(num(d.y)) });
      continue;
    }
    if (e.type !== CUSTOM_EVENT) continue;
    const { tag, payload } = e.data as { tag?: unknown; payload?: unknown };
    if (!payload || typeof payload !== "object") continue;
    const p = payload as Record<string, unknown>;
    if (tag === CLICK_TAG) {
      const selector = str(p.selector, 300);
      if (!selector) continue;
      const click: ReplayClick = { at: e.timestamp, selector, tag: str(p.tag, 40) };
      for (const k of ["label", "text", "role", "testid"] as const) if (str(p[k], 200)) click[k] = str(p[k], 200);
      out.clicks.push(click);
    } else if (tag === CONSOLE_TAG) {
      const level = (CONSOLE_LEVELS as readonly string[]).includes(str(p.level)) ? (p.level as ConsoleLevel) : "log";
      out.console.push({ at: e.timestamp, level, message: str(p.message) });
    } else if (tag === NETWORK_TAG) {
      const url = str(p.url);
      if (!url) continue;
      out.network.push({ at: num(p.started_at) || e.timestamp, method: str(p.method, 16).toUpperCase() || "GET", url, status: num(p.status), durationMs: num(p.duration_ms), request: networkPart(p.request), response: networkPart(p.response) });
    } else if (tag === OPTIONS_TAG && !out.privacy) {
      out.privacy = { maskAllText: p.mask_all_text === true, maskAllInputs: p.mask_all_inputs === true, blockAllMedia: p.block_all_media === true };
    }
  }
  return out;
}

/** `a` with `b` after it: what a newly loaded page of segments adds. */
export function mergeExtras(a: ReplayExtras, b: ReplayExtras): ReplayExtras {
  if (b.clicks.length + b.pointer.length + b.console.length + b.network.length === 0 && (a.privacy || !b.privacy)) return a;
  // A page is recorded one way from its first snapshot on: the first word on it stands.
  return { clicks: [...a.clicks, ...b.clicks], pointer: [...a.pointer, ...b.pointer], console: [...a.console, ...b.console], network: [...a.network, ...b.network], privacy: a.privacy ?? b.privacy };
}

/** How far apart the SDK's report of a click and the recorder's may be and still be one click. */
const CLICK_MATCH_MS = 150;

/**
 * Every click of the recording in time order: the ones the SDK named, and the ones only the
 * recorder saw. The two report the same click a few milliseconds apart; the named one is kept.
 */
export function replayClicks(x: Pick<ReplayExtras, "clicks" | "pointer">): ReplayClick[] {
  if (x.pointer.length === 0) return x.clicks;
  const taken = new Set<number>();
  const alone = x.pointer.filter((p) => {
    let best = -1;
    x.clicks.forEach((c, i) => {
      if (taken.has(i) || Math.abs(c.at - p.at) > CLICK_MATCH_MS) return;
      if (best < 0 || Math.abs(c.at - p.at) < Math.abs(x.clicks[best].at - p.at)) best = i;
    });
    if (best < 0) return true;
    taken.add(best);
    return false;
  });
  return alone.length === 0 ? x.clicks : [...x.clicks, ...alone].sort((a, b) => a.at - b.at);
}

/** What a click is called on the timeline: what the control says when the recording has it, its selector when not, its place when neither. */
export const clickTitle = (c: ReplayClick): string => c.text || c.label || c.selector || `Pointer at ${c.x ?? 0}, ${c.y ?? 0}`;

/** Where in the recording `?t=` opens it: `atMs` past its end is its end, never its start. */
export const clampOpening = (atMs: number, totalMs: number): number => Math.min(Math.max(0, atMs), Math.max(0, totalMs));

/**
 * Style for what the recording left out, so that a blocked picture reads as "not recorded" and not
 * as a broken page. A canvas is never recorded; media only where the app kept the default.
 * The player runs no script, and a canvas without script is its fallback content with no size,
 * so the page would close up around it: it is given the size its attributes say, or the default
 * 300 by 150 where the browser cannot read them from CSS.
 */
export function placeholderRules(privacy: ReplayPrivacy | undefined): string[] {
  const hatch = "background: repeating-linear-gradient(135deg, rgba(120, 130, 150, 0.16) 0 6px, rgba(120, 130, 150, 0.28) 6px 12px) !important; border-radius: 4px;";
  const rules = [`canvas { display: inline-block; width: 300px; height: 150px; width: attr(width px, 300px); height: attr(height px, 150px); ${hatch} }`, `.apilens-block { ${hatch} }`];
  if (privacy?.blockAllMedia) rules.push(`img:not([src]):not([srcset]), svg:empty, video:empty:not([src]), picture:empty, iframe:not([src]):not([srcdoc]), object:empty, embed:not([src]) { ${hatch} }`);
  return rules;
}

/** One row of the timeline: a session event or a click. */
export interface TimelineItem {
  key: string;
  kind: ReplayMarkKind | "click";
  offsetMs: number;
  inside: boolean;
  /** Position in the session's events, for an event. */
  event?: number;
  /** Position in the recording's clicks, for a click. */
  click?: number;
}

/** The session's events and the recording's clicks as one list in time order. */
export function timelineItems(marks: readonly ReplayMark[], clicks: readonly ReplayClick[], startMs: number, totalMs: number): TimelineItem[] {
  const items: TimelineItem[] = marks.map((m) => ({ key: `e${m.index}`, kind: m.kind, offsetMs: m.offsetMs, inside: m.inside, event: m.index }));
  clicks.forEach((c, i) => {
    const offsetMs = c.at - startMs;
    items.push({ key: `c${i}`, kind: "click", offsetMs, inside: offsetMs >= 0 && offsetMs <= totalMs, click: i });
  });
  // At the same moment the click comes first: it is what set the call or the navigation off. The
  // sort is stable, so events keep their own order.
  return items.sort((a, b) => a.offsetMs - b.offsetMs || Number(b.kind === "click") - Number(a.kind === "click"));
}

/** The position in `items` (sorted by time) of the last one at or before `timeMs`; -1 before the first. */
export function currentAt(items: readonly { offsetMs: number }[], timeMs: number): number {
  let at = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].offsetMs <= timeMs) at = i;
    else break;
  }
  return at;
}

/** How far apart a session's call and a recorded call may start and still be the same call. */
const NETWORK_MATCH_MS = 5000;

/**
 * The recorded details of each of the session's calls: `out[i]` belongs to `events[i]`. A call and
 * its details are two reports of one fetch, joined by method, host and path and the nearest start;
 * each recorded call is given to one event only.
 */
export function networkDetails(events: readonly RumReplayEvent[], calls: readonly ReplayNetworkCall[]): (ReplayNetworkCall | undefined)[] {
  const where = calls.map((c) => {
    try {
      const u = new URL(c.url);
      return { host: u.host, path: u.pathname };
    } catch {
      return null;
    }
  });
  const taken = new Set<number>();
  return events.map((e) => {
    if (e.type !== "resource") return undefined;
    const at = Date.parse(e.timestamp);
    let best = -1;
    let gap = NETWORK_MATCH_MS + 1;
    calls.forEach((c, i) => {
      const w = where[i];
      if (taken.has(i) || !w || c.method !== (e.method || "GET").toUpperCase() || w.host !== (e.url_host ?? "") || w.path !== (e.url_path || "/")) return;
      const d = Math.abs(c.at - at);
      if (d < gap) {
        gap = d;
        best = i;
      }
    });
    if (best < 0) return undefined;
    taken.add(best);
    return calls[best];
  });
}
