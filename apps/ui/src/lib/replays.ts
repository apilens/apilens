// Session replay (ADR 0020): the list of recordings and the player. Pure helpers (URL state,
// labels, formats, the timeline's marks), unit-tested in replays.test.ts.
import type { QueryRange, RumReplay, RumReplayEvent, RumReplayMatch } from "./identity";
import { DEFAULT_PER, PAGE_SIZES } from "./pagination";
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

/** The orders of the list as `GET /rum/replays` takes them: the latest started, the longest, the most errors. */
export const REPLAY_SORTS = ["started", "duration", "errors"] as const;
export type ReplaySort = (typeof REPLAY_SORTS)[number];
export const DEFAULT_REPLAY_SORT: ReplaySort = "started";

/** What comes first under each order, for the caption and the column titles. */
export const REPLAY_SORT_FIRST: Record<ReplaySort, string> = { started: "the latest first", duration: "the longest first", errors: "the most errors first" };

/**
 * The list's URL state: a range, an environment, the search inside the recordings (ADR 0024):
 * what was clicked, what the console printed, and at which level; the order, and the page size.
 * The page itself (`?page=`) is not part of it: any link built from this state starts at page 1.
 */
export interface ReplaysQuery extends RumQuery {
  click: string;
  console: string;
  level: ReplayConsoleLevel | "";
  sort: ReplaySort;
  per: number;
}

const NO_QUERY: ReplaysQuery = { range: DEFAULT_RUM_RANGE, env: "", click: "", console: "", level: "", sort: DEFAULT_REPLAY_SORT, per: DEFAULT_PER };

/** A search term as the API takes it: trimmed, cut to the limit; one too short to search is dropped. */
function term(v: string): string {
  const t = [...v.trim()].slice(0, REPLAY_SEARCH_MAX).join("").trim();
  return [...t].length < REPLAY_SEARCH_MIN ? "" : t;
}

export function parseReplaysQuery(raw: Raw): ReplaysQuery {
  const range = one(raw.range);
  const level = one(raw.level);
  const sort = one(raw.sort);
  const per = Number(one(raw.per));
  return {
    range: (RUM_RANGES as readonly string[]).includes(range) ? (range as QueryRange) : DEFAULT_RUM_RANGE,
    env: one(raw.env).slice(0, 64),
    click: term(one(raw.click)),
    console: term(one(raw.console)),
    level: (REPLAY_CONSOLE_LEVELS as readonly string[]).includes(level) ? (level as ReplayConsoleLevel) : "",
    sort: (REPLAY_SORTS as readonly string[]).includes(sort) ? (sort as ReplaySort) : DEFAULT_REPLAY_SORT,
    per: PAGE_SIZES.includes(per) ? per : DEFAULT_PER,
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
  if (q.sort !== DEFAULT_REPLAY_SORT) p.push(["sort", q.sort]);
  if (q.per !== DEFAULT_PER) p.push(["per", String(q.per)]);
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

/** The tabs beside the player; the first is the one a recording opens on. */
export const REPLAY_TABS = ["timeline", "clicks", "console", "network"] as const;
export type ReplayTab = (typeof REPLAY_TABS)[number];

/** The player's `?tab=`: the first tab for anything else. */
export function parseReplayTab(raw: string | string[] | undefined): ReplayTab {
  const v = one(raw);
  return (REPLAY_TABS as readonly string[]).includes(v) ? (v as ReplayTab) : REPLAY_TABS[0];
}

/** The page's query string with `tab` chosen: the rest (`?t=`) is kept, the first tab is left out. */
export function replayTabSearch(search: string, tab: ReplayTab): string {
  const p = new URLSearchParams(search);
  if (tab === REPLAY_TABS[0]) p.delete("tab");
  else p.set("tab", tab);
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** The speeds the player offers. */
export const REPLAY_SPEEDS = [0.5, 1, 2, 4, 8, 16] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];

/** What the player remembers between recordings, in the browser's storage under `REPLAY_PREFS_KEY`. */
export interface ReplayPrefs {
  speed: ReplaySpeed;
  /** Jump over stretches where the person did nothing. */
  skip: boolean;
}
export const REPLAY_PREFS_KEY = "apilens.replay.prefs";
export const DEFAULT_REPLAY_PREFS: ReplayPrefs = { speed: 1, skip: true };

/** The stored preferences, with the default for anything missing or not one of the choices. */
export function parseReplayPrefs(raw: string | null | undefined): ReplayPrefs {
  try {
    const v = JSON.parse(raw ?? "") as Partial<ReplayPrefs> | null;
    if (!v || typeof v !== "object") return DEFAULT_REPLAY_PREFS;
    return { speed: (REPLAY_SPEEDS as readonly number[]).includes(v.speed as number) ? (v.speed as ReplaySpeed) : DEFAULT_REPLAY_PREFS.speed, skip: typeof v.skip === "boolean" ? v.skip : DEFAULT_REPLAY_PREFS.skip };
  } catch {
    return DEFAULT_REPLAY_PREFS;
  }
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

// The recorder's event types and the sources of its incremental snapshots that the page reads.
const FULL_SNAPSHOT_EVENT = 2;
const INCREMENTAL_EVENT = 3;
const META_EVENT = 4;
const MUTATION = 0;
const MOUSE_MOVE = 1;
const MOUSE_INTERACTION = 2;
const SCROLL = 3;
const INPUT = 5;
const TOUCH_MOVE = 6;
const CANVAS_MUTATION = 9;

/** A pointer-move frame that carries no position: the player throws on one when it seeks. */
function emptyMove(e: RecorderEvent): boolean {
  if (e.type !== INCREMENTAL_EVENT || !e.data || typeof e.data !== "object") return false;
  const d = e.data as { source?: unknown; positions?: unknown };
  return (d.source === MOUSE_MOVE || d.source === TOUCH_MOVE) && Array.isArray(d.positions) && d.positions.length === 0;
}

/**
 * The recorder events of a page of segments, in order, and the segment to ask for after them.
 * Anything that is not a recorder event (no numeric type and timestamp) is left out, and so is a
 * pointer-move frame without positions: the player would throw on either.
 */
export function pageEvents(segments: readonly { segment_id: number; events: unknown[] }[], from: number): { events: RecorderEvent[]; next: number } {
  const events: RecorderEvent[] = [];
  let next = from;
  for (const s of [...segments].sort((a, b) => a.segment_id - b.segment_id)) {
    for (const e of Array.isArray(s.events) ? s.events : []) {
      const ev = e as Partial<RecorderEvent> | null;
      if (ev && typeof ev.type === "number" && typeof ev.timestamp === "number" && !emptyMove(ev as RecorderEvent)) events.push(ev as RecorderEvent);
    }
    next = Math.max(next, s.segment_id + 1);
  }
  return { events, next };
}

/** Whether the player can draw `events`: it needs the page's size (a meta event) and its first full snapshot. */
export const hasFirstSnapshot = (events: readonly RecorderEvent[]): boolean => events.some((e) => e.type === META_EVENT) && events.some((e) => e.type === FULL_SNAPSHOT_EVENT);

/** A picture the recorder took of a `<canvas>` (ADR 0020, `recordCanvas`): which canvas, when, and the picture. */
export interface CanvasFrame {
  /** The recorder's id of the canvas element. */
  id: number;
  /** When it was taken, in epoch milliseconds. */
  at: number;
  /** The picture, as a `data:` URL of an image. */
  url: string;
}

const CANVAS_PICTURE_TYPE = /^image\/(webp|png|jpeg)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The picture in a recorder's canvas frame (an incremental snapshot of source 9 that draws one
 * image over the whole canvas), or null. Only a plain image is taken, and only as base64, so
 * nothing a recording says can become anything but a picture. Drawing commands recorded one by one
 * are not replayed: that would need script to run in the player's frame.
 */
export function canvasFrame(e: RecorderEvent): CanvasFrame | null {
  if (e.type !== INCREMENTAL_EVENT || !e.data || typeof e.data !== "object") return null;
  const d = e.data as { source?: unknown; id?: unknown; commands?: unknown };
  if (d.source !== CANVAS_MUTATION || typeof d.id !== "number" || !Array.isArray(d.commands)) return null;
  for (const c of d.commands as { property?: unknown; args?: unknown }[]) {
    if (!c || c.property !== "drawImage" || !Array.isArray(c.args)) continue;
    const bitmap = c.args[0] as { rr_type?: unknown; args?: unknown } | null;
    if (!bitmap || bitmap.rr_type !== "ImageBitmap" || !Array.isArray(bitmap.args)) continue;
    const blob = bitmap.args[0] as { rr_type?: unknown; type?: unknown; data?: unknown } | null;
    if (!blob || blob.rr_type !== "Blob" || typeof blob.type !== "string" || !CANVAS_PICTURE_TYPE.test(blob.type) || !Array.isArray(blob.data)) continue;
    const buffer = blob.data[0] as { rr_type?: unknown; base64?: unknown } | null;
    if (!buffer || buffer.rr_type !== "ArrayBuffer" || typeof buffer.base64 !== "string" || !BASE64.test(buffer.base64)) continue;
    return { id: d.id, at: e.timestamp, url: `data:${blob.type};base64,${buffer.base64}` };
  }
  return null;
}

/** The canvas pictures of a recording, by canvas, each list in the order they were taken. */
export type CanvasFrames = Map<number, CanvasFrame[]>;

const CANVAS_DATA_URL = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * The pictures of the canvases a snapshot (2) or a DOM change (3, source 0) brought with it: what
 * each canvas showed when it entered the recording (`rr_dataURL` on the element).
 */
export function snapshotCanvasFrames(e: RecorderEvent): CanvasFrame[] {
  if (!e.data || typeof e.data !== "object") return [];
  const d = e.data as { source?: unknown; node?: unknown; adds?: unknown };
  const roots: unknown[] = e.type === FULL_SNAPSHOT_EVENT ? [d.node] : e.type === INCREMENTAL_EVENT && d.source === MUTATION && Array.isArray(d.adds) ? d.adds.map((a) => (a as { node?: unknown } | null)?.node) : [];
  const out: CanvasFrame[] = [];
  const stack = roots;
  while (stack.length > 0) {
    const n = stack.pop() as { id?: unknown; tagName?: unknown; attributes?: Record<string, unknown>; childNodes?: unknown } | null | undefined;
    if (!n || typeof n !== "object") continue;
    const url = n.attributes?.rr_dataURL;
    if (typeof n.id === "number" && String(n.tagName).toLowerCase() === "canvas" && typeof url === "string" && CANVAS_DATA_URL.test(url)) out.push({ id: n.id, at: e.timestamp, url });
    if (Array.isArray(n.childNodes)) for (const c of n.childNodes) stack.push(c);
  }
  return out;
}

/** Adds the canvas pictures among `events` to `frames`, keeping each canvas's list in time order. */
export function addCanvasFrames(frames: CanvasFrames, events: readonly RecorderEvent[]): CanvasFrames {
  for (const e of events) {
    const one = canvasFrame(e);
    for (const f of one ? [one] : snapshotCanvasFrames(e)) {
      const list = frames.get(f.id) ?? [];
      if (list.length > 0 && list[list.length - 1].at > f.at) {
        list.push(f);
        list.sort((a, b) => a.at - b.at);
      } else list.push(f);
      frames.set(f.id, list);
    }
  }
  return frames;
}

/** The picture a canvas shows at `at` (epoch milliseconds): the last one taken by then, or null before the first. */
export function canvasFrameAt(list: readonly CanvasFrame[], at: number): CanvasFrame | null {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].at <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? list[lo - 1] : null;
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
export const PAUSE_TAG = "apilens.pause";
// The recorder's own event for a click: an incremental snapshot (3) of a mouse interaction (2) of type click (2).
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
  /** The control's id in the recorder's mirror, where the SDK wrote it: the player finds the element by it. */
  nodeId?: number;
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
  /** The app keeps chosen elements readable while the rest is masked. */
  unmask?: boolean;
}

/** A page the recording was on, from the moment it opened. */
export interface ReplayPage {
  /** Epoch milliseconds. */
  at: number;
  href: string;
}

/** Why the recorder stopped for a while: nobody did anything, or one change of the page was too large to record. */
export type ReplayPauseReason = "idle" | "mutations";
/** A moment the recorder paused. It goes on with a fresh snapshot at the next activity. */
export interface ReplayPause {
  at: number;
  reason: ReplayPauseReason;
  /** Elements the change touched, for `mutations`. */
  count?: number;
}
export const PAUSE_LABEL: Record<ReplayPauseReason, string> = { idle: "Recording paused: no activity", mutations: "Recording paused: the page changed more than 10,000 elements at once" };

export interface ReplayExtras {
  clicks: ReplayClick[];
  /** Clicks as the recorder saw them: a place on the page, no control. Recordings made before the SDK named clicks have only these. */
  pointer: ReplayClick[];
  console: ReplayConsoleLine[];
  network: ReplayNetworkCall[];
  /** The pages the recording went through, in time order. */
  pages: ReplayPage[];
  /** When the page answered: every change of the DOM, scroll, input and new page, in time order. What a dead click is judged against. */
  activity: number[];
  pauses: ReplayPause[];
  /** Absent in recordings made before the SDK wrote it. */
  privacy?: ReplayPrivacy;
}
export const NO_EXTRAS: ReplayExtras = { clicks: [], pointer: [], console: [], network: [], pages: [], activity: [], pauses: [] };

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
  const out: ReplayExtras = { clicks: [], pointer: [], console: [], network: [], pages: [], activity: [], pauses: [] };
  for (const e of events) {
    if (!e.data || typeof e.data !== "object") continue;
    if (e.type === META_EVENT) {
      const href = str((e.data as { href?: unknown }).href);
      if (href) out.pages.push({ at: e.timestamp, href });
      out.activity.push(e.timestamp);
      continue;
    }
    if (e.type === INCREMENTAL_EVENT) {
      const d = e.data as { source?: unknown; type?: unknown; x?: unknown; y?: unknown };
      if (d.source === MUTATION || d.source === SCROLL || d.source === INPUT) out.activity.push(e.timestamp);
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
      if (typeof p.node_id === "number" && Number.isInteger(p.node_id) && p.node_id > 0) click.nodeId = p.node_id;
      out.clicks.push(click);
    } else if (tag === CONSOLE_TAG) {
      const level = (CONSOLE_LEVELS as readonly string[]).includes(str(p.level)) ? (p.level as ConsoleLevel) : "log";
      out.console.push({ at: e.timestamp, level, message: str(p.message) });
    } else if (tag === NETWORK_TAG) {
      const url = str(p.url);
      if (!url) continue;
      out.network.push({ at: num(p.started_at) || e.timestamp, method: str(p.method, 16).toUpperCase() || "GET", url, status: num(p.status), durationMs: num(p.duration_ms), request: networkPart(p.request), response: networkPart(p.response) });
    } else if (tag === PAUSE_TAG) {
      if (p.reason !== "idle" && p.reason !== "mutations") continue;
      const pause: ReplayPause = { at: e.timestamp, reason: p.reason };
      if (num(p.count) > 0) pause.count = Math.round(num(p.count));
      out.pauses.push(pause);
    } else if (tag === OPTIONS_TAG && !out.privacy) {
      out.privacy = { maskAllText: p.mask_all_text === true, maskAllInputs: p.mask_all_inputs === true, blockAllMedia: p.block_all_media === true };
      if (p.unmask === true) out.privacy.unmask = true;
    }
  }
  return out;
}

/** `a` with `b` after it: what a newly loaded page of segments adds. */
export function mergeExtras(a: ReplayExtras, b: ReplayExtras): ReplayExtras {
  if (b.clicks.length + b.pointer.length + b.console.length + b.network.length + b.pages.length + b.activity.length + b.pauses.length === 0 && (a.privacy || !b.privacy)) return a;
  // A page is recorded one way from its first snapshot on: the first word on it stands.
  return { clicks: [...a.clicks, ...b.clicks], pointer: [...a.pointer, ...b.pointer], console: [...a.console, ...b.console], network: [...a.network, ...b.network], pages: [...a.pages, ...b.pages], activity: [...a.activity, ...b.activity], pauses: [...a.pauses, ...b.pauses], privacy: a.privacy ?? b.privacy };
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

/** What a click turned out to be: one the page did not answer, or one of a burst on the same control. */
export type ClickKind = "dead" | "rage";
export const CLICK_KIND_LABEL: Record<ClickKind, string> = { dead: "Dead click", rage: "Rage click" };

/** How long the page has to answer a click before it counts as dead. */
const DEAD_CLICK_MS = 3000;
/** A rage click: this many clicks on one control within this long. */
const RAGE_CLICKS = 3;
const RAGE_CLICK_MS = 1000;
const CONTROL_TAGS = ["button", "a", "input", "summary"];
const CONTROL_ROLES = ["button", "link"];
const isControl = (c: ReplayClick): boolean => CONTROL_TAGS.includes(c.tag.toLowerCase()) || CONTROL_ROLES.includes((c.role ?? "").toLowerCase());

/**
 * The kind of each click, `out[i]` for `clicks[i]` (in time order); undefined for an ordinary one.
 * Dead: a click on a control that nothing follows for three seconds, no change of the DOM, scroll,
 * input or new page (`activity`, in time order). A click less than three seconds before the
 * recording's end (`endAt`) is not judged. Rage: three or more clicks on the same selector within a
 * second; each of them is one, and rage is what a click that is both is called.
 */
export function clickKinds(clicks: readonly ReplayClick[], activity: readonly number[], endAt: number): (ClickKind | undefined)[] {
  const kinds = clicks.map((c): ClickKind | undefined => {
    if (!isControl(c) || c.at + DEAD_CLICK_MS > endAt) return undefined;
    // The first activity at or after the click.
    let lo = 0;
    let hi = activity.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (activity[mid] < c.at) lo = mid + 1;
      else hi = mid;
    }
    return lo < activity.length && activity[lo] <= c.at + DEAD_CLICK_MS ? undefined : "dead";
  });
  const by = new Map<string, number[]>();
  clicks.forEach((c, i) => {
    if (c.selector) by.set(c.selector, [...(by.get(c.selector) ?? []), i]);
  });
  for (const hits of by.values()) {
    for (let i = 0; i + RAGE_CLICKS <= hits.length; i++) {
      if (clicks[hits[i + RAGE_CLICKS - 1]].at - clicks[hits[i]].at > RAGE_CLICK_MS) continue;
      for (let k = 0; k < RAGE_CLICKS; k++) kinds[hits[i + k]] = "rage";
    }
  }
  return kinds;
}

/** The address of the page the recording shows at `atMs` (epoch milliseconds): the last one opened by then, the first before that. */
export function currentUrl(pages: readonly ReplayPage[], atMs: number): string {
  let href = pages[0]?.href ?? "";
  for (const p of pages) {
    if (p.at <= atMs) href = p.href;
    else break;
  }
  return href;
}

/** How far the player enlarges a page recorded smaller than the stage. */
export const REPLAY_MAX_UPSCALE = 1.5;

/** The scale that fits a page recorded at `pageW` by `pageH` into the stage, enlarged no further than the limit. */
export function stageScale(stageW: number, stageH: number, pageW: number, pageH: number): number {
  if (!(stageW > 0 && stageH > 0 && pageW > 0 && pageH > 0)) return 1;
  return Math.min(stageW / pageW, stageH / pageH, REPLAY_MAX_UPSCALE);
}

/** The moment under the pointer on a scrubber `width` wide, `x` from its left; the thumb stops `inset` short of each end. */
export function trackTime(x: number, width: number, totalMs: number, inset = 0): number {
  const run = width - 2 * inset;
  if (!(run > 0) || !(totalMs > 0)) return 0;
  return Math.round(Math.min(Math.max(0, (x - inset) / run), 1) * totalMs);
}

/** Where on a scrubber `width` wide the moment `timeMs` is, from its left: what `trackTime` reads back. */
export function xAtTime(timeMs: number, width: number, totalMs: number, inset = 0): number {
  const run = width - 2 * inset;
  if (!(run > 0) || !(totalMs > 0)) return inset;
  return inset + Math.min(Math.max(0, timeMs / totalMs), 1) * run;
}

/** How far the scrubber can be enlarged. At 1 it is as wide as its place in the bar. */
export const REPLAY_ZOOMS = [1, 2, 4, 8, 16] as const;
export type ReplayZoom = (typeof REPLAY_ZOOMS)[number];

/** The zoom one step in (`by` 1) or out (-1) of `zoom`: the same one at either end. */
export function zoomStep(zoom: ReplayZoom, by: 1 | -1): ReplayZoom {
  const at = REPLAY_ZOOMS.indexOf(zoom);
  return REPLAY_ZOOMS[Math.min(Math.max(0, (at < 0 ? 0 : at) + by), REPLAY_ZOOMS.length - 1)];
}

/**
 * The scrubber enlarged: `view` pixels of it show, it is `zoom` times that wide in all, and the
 * reader scrolls it sideways. The whole of it is one `trackTime` scrubber `view * zoom` wide, so a
 * moment and a pixel are told apart the same way at every zoom.
 */
export interface ZoomedTrack {
  totalMs: number;
  view: number;
  zoom: number;
  /** How far the thumb stops short of each end. */
  inset: number;
}

/** The part of the recording a scrubber scrolled `scroll` from its left shows. */
export function zoomWindow(t: ZoomedTrack, scroll: number): { fromMs: number; toMs: number } {
  const width = t.view * t.zoom;
  return { fromMs: trackTime(scroll, width, t.totalMs, t.inset), toMs: trackTime(scroll + t.view, width, t.totalMs, t.inset) };
}

/** Whether the moment `timeMs` shows on a scrubber scrolled `scroll` from its left. */
export function inZoomWindow(t: ZoomedTrack, scroll: number, timeMs: number): boolean {
  const x = xAtTime(timeMs, t.view * t.zoom, t.totalMs, t.inset);
  return x >= scroll && x <= scroll + t.view;
}

/** How far to scroll the scrubber so that the moment `anchorMs` is `anchorX` pixels from the left of what shows; never past either end. */
export function zoomScroll(t: ZoomedTrack, anchorMs: number, anchorX: number): number {
  const width = t.view * t.zoom;
  return Math.min(Math.max(0, xAtTime(anchorMs, width, t.totalMs, t.inset) - anchorX), Math.max(0, width - t.view));
}

/** What a zoom made with the buttons holds still: the playhead where it shows, or the middle when it is out of sight. */
export function zoomAnchor(t: ZoomedTrack, scroll: number, timeMs: number): { ms: number; x: number } {
  return { ms: timeMs, x: inZoomWindow(t, scroll, timeMs) ? xAtTime(timeMs, t.view * t.zoom, t.totalMs, t.inset) - scroll : t.view / 2 };
}

/** Where a playhead that left the view is put back: this far into it, so what comes next shows. */
const FOLLOW_LEAD = 0.1;

/**
 * Where the scrubber scrolls to as the playhead goes from `prevMs` to `timeMs`. It follows a
 * playhead that leaves the view, and one the reader moved (`moved`: a seek). A playhead that was
 * already out of sight is left there: the reader scrolled away from it.
 */
export function followScroll(t: ZoomedTrack, scroll: number, timeMs: number, prevMs: number, moved = false): number {
  if (inZoomWindow(t, scroll, timeMs)) return scroll;
  if (!moved && !inZoomWindow(t, scroll, prevMs)) return scroll;
  return zoomScroll(t, timeMs, t.view * FOLLOW_LEAD);
}

/** How far from a click the playhead may be for the player to still show the page the click landed on. */
export const HIGHLIGHT_WINDOW_MS = 2000;
export const nearClick = (timeMs: number, clickMs: number): boolean => Math.abs(timeMs - clickMs) <= HIGHLIGHT_WINDOW_MS;

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where an element of the recorded page (`rect`, in its pixels) is on the stage: the page is drawn at `scale`, its corner at `offset`. */
export function highlightBox(rect: Box, scale: number, offset: { left: number; top: number }): Box {
  return { left: offset.left + rect.left * scale, top: offset.top + rect.top * scale, width: rect.width * scale, height: rect.height * scale };
}

/** Where in the recording `?t=` opens it: `atMs` past its end is its end, never its start. */
export const clampOpening = (atMs: number, totalMs: number): number => Math.min(Math.max(0, atMs), Math.max(0, totalMs));

/**
 * Style for what the recording left out, so that a blocked picture reads as "not recorded" and not
 * as a broken page. A canvas is recorded only where the app asked for it; media only where the app
 * kept the default. Without canvas frames the player runs no script, and a canvas without script is
 * its fallback content with no size, so the page would close up around it: it is given the size its
 * attributes say, or the default 300 by 150 where the browser cannot read them from CSS. A recorded
 * picture of the canvas (`canvasFrame`) is painted over the placeholder by the page.
 */
export function placeholderRules(privacy: ReplayPrivacy | undefined): string[] {
  const hatch = "background: repeating-linear-gradient(135deg, rgba(120, 130, 150, 0.16) 0 6px, rgba(120, 130, 150, 0.28) 6px 12px) !important; border-radius: 4px;";
  const rules = [`canvas { display: inline-block; width: 300px; height: 150px; width: attr(width px, 300px); height: attr(height px, 150px); ${hatch} }`, `.apilens-block { ${hatch} }`];
  if (privacy?.blockAllMedia) rules.push(`img:not([src]):not([srcset]), svg:empty, video:empty:not([src]), picture:empty, iframe:not([src]):not([srcdoc]), object:empty, embed:not([src]) { ${hatch} }`);
  return rules;
}

/** One row of the timeline: a session event, a click, a pause of the recorder, or the recording's end. */
export interface TimelineItem {
  key: string;
  kind: ReplayMarkKind | "click" | "pause" | "end";
  offsetMs: number;
  inside: boolean;
  /** Position in the session's events, for an event. */
  event?: number;
  /** Position in the recording's clicks, for a click. */
  click?: number;
  /** Position in the recording's pauses, for a pause. */
  pause?: number;
}

/** The tab a mark on the scrubber opens: the one that lists it. */
export const markTab = (kind: TimelineItem["kind"]): ReplayTab => (kind === "click" ? "clicks" : kind === "call" || kind === "failed" ? "network" : "timeline");

/** What the timeline's last row says, and what it does not: the recorder stopping is not the person leaving. */
export const END_LABEL = "Recording ended";
export const END_HINT = "The last thing the recorder sent. The person may have stayed on the page longer.";

/**
 * Where a recording that ended at `endedAt` stops, in milliseconds from `startMs` (epoch): never
 * outside the `totalMs` the player has, and its end when `endedAt` is not a time.
 */
export function recordingEndMs(endedAt: string, startMs: number, totalMs: number): number {
  const total = Math.max(0, totalMs);
  const at = Date.parse(endedAt) - startMs;
  return Number.isFinite(at) ? Math.min(Math.max(0, at), total) : total;
}

/**
 * The session's events and the recording's clicks and pauses as one list in time order. With `endMs`
 * (a recording that has ended, see `recordingEndMs`) the list has one more row at that moment:
 * where the recording stops.
 */
export function timelineItems(marks: readonly ReplayMark[], clicks: readonly ReplayClick[], startMs: number, totalMs: number, pauses: readonly ReplayPause[] = [], endMs?: number): TimelineItem[] {
  const items: TimelineItem[] = marks.map((m) => ({ key: `e${m.index}`, kind: m.kind, offsetMs: m.offsetMs, inside: m.inside, event: m.index }));
  clicks.forEach((c, i) => {
    const offsetMs = c.at - startMs;
    items.push({ key: `c${i}`, kind: "click", offsetMs, inside: offsetMs >= 0 && offsetMs <= totalMs, click: i });
  });
  pauses.forEach((p, i) => {
    const offsetMs = p.at - startMs;
    items.push({ key: `p${i}`, kind: "pause", offsetMs, inside: offsetMs >= 0 && offsetMs <= totalMs, pause: i });
  });
  if (endMs !== undefined) items.push({ key: "end", kind: "end", offsetMs: endMs, inside: true });
  // At the same moment the click comes first: it is what set the call or the navigation off, and
  // the end comes last. The sort is stable, so events keep their own order.
  return items.sort((a, b) => a.offsetMs - b.offsetMs || Number(a.kind === "end") - Number(b.kind === "end") || Number(b.kind === "click") - Number(a.kind === "click"));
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

/** The longest text `formatHtml` gives back, and the most of one stylesheet or script it shows. */
export const FORMAT_HTML_MAX = 500_000;
const FORMAT_RAW_MAX = 4000;
const FORMAT_INLINE_MAX = 120;
const FORMAT_DATA_URL_MAX = 256;
const FORMAT_DEPTH_MAX = 60;
export const FORMAT_HTML_CUT = "<!-- Cut here: the page is longer than 500,000 characters. -->";

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
/** Elements whose content is kept as written: its spaces and line breaks mean something. */
const RAW_TAGS = new Set(["pre", "script", "style", "textarea"]);
const START_TAG = /<([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/y;
const END_TAG = /<\/([a-zA-Z][^\s>]*)[^>]*>/y;
const ATTRIBUTE = /([^\s=/"'>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
/** What the player wrote on the page for itself: not part of the recorded page. */
const playerAttribute = (name: string): boolean => name.startsWith("rr_") || name.startsWith("data-rr") || name.startsWith("rrweb-");
const PLAYER_CLASS = "rrweb-paused";

/** A start tag without the player's own attributes, and with a long `data:` URL cut short. */
function startTag(name: string, attributes: string): string {
  let tag = `<${name}`;
  for (const m of attributes.matchAll(ATTRIBUTE)) {
    const key = m[1].toLowerCase();
    if (playerAttribute(key)) continue;
    let value = m[2];
    const quote = value?.[0] === '"' || value?.[0] === "'" ? value[0] : "";
    const inner = value === undefined ? "" : quote ? value.slice(1, -1) : value;
    if (key === "class" && inner.split(/\s+/).includes(PLAYER_CLASS)) {
      const rest = inner.split(/\s+/).filter((c) => c && c !== PLAYER_CLASS);
      if (rest.length === 0) continue;
      value = `${quote}${rest.join(" ")}${quote}`;
    } else if (quote && inner.length > FORMAT_DATA_URL_MAX && inner.startsWith("data:")) {
      value = `${quote}${inner.slice(0, 64)}... (${inner.length.toLocaleString("en-US")} characters)${quote}`;
    }
    tag += value === undefined ? ` ${m[1]}` : ` ${m[1]}=${value}`;
  }
  return `${tag}>`;
}

/**
 * The HTML of a replayed page (`outerHTML` of its root) made readable: one element a line, indented
 * by nesting, without what the player wrote on the page for itself (its `rr_`, `data-rr` and
 * `rrweb-` attributes, its paused class, the empty stylesheet it puts before the head). What is
 * inside `<pre>`, `<script>`, `<style>` and `<textarea>` is kept as written; a stylesheet or script
 * longer than 4,000 characters is cut with a note, and so is the whole past 500,000. Text is not
 * changed beyond its spacing: what the recording masked stays masked. The result is text to show,
 * never markup to parse.
 */
export function formatHtml(html: string): string {
  const lines: string[] = [];
  let size = 0;
  let depth = 0;
  let cut = false;
  const put = (text: string) => {
    const line = "  ".repeat(Math.min(depth, FORMAT_DEPTH_MAX)) + text;
    if (size + line.length + 1 > FORMAT_HTML_MAX - FORMAT_HTML_CUT.length) cut = true;
    else {
      lines.push(line);
      size += line.length + 1;
    }
  };
  const tidy = (text: string) => text.replace(/\s+/g, " ").trim();
  let i = 0;
  while (i < html.length && !cut) {
    if (html[i] !== "<") {
      const end = html.indexOf("<", i);
      const text = tidy(html.slice(i, end < 0 ? html.length : end));
      if (text) put(text);
      i = end < 0 ? html.length : end;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      const stop = end < 0 ? html.length : end + 3;
      put(html.slice(i, stop));
      i = stop;
      continue;
    }
    END_TAG.lastIndex = i;
    const closing = END_TAG.exec(html);
    if (closing) {
      depth = Math.max(0, depth - 1);
      put(`</${closing[1]}>`);
      i = END_TAG.lastIndex;
      continue;
    }
    START_TAG.lastIndex = i;
    const opening = START_TAG.exec(html);
    if (!opening) {
      // A doctype, or a "<" that opens nothing: kept as it is, up to the next tag.
      const end = html.startsWith("<!", i) ? html.indexOf(">", i) + 1 || html.length : html.indexOf("<", i + 1);
      const stop = end < 0 ? html.length : end;
      const text = tidy(html.slice(i, stop));
      if (text) put(text);
      i = stop;
      continue;
    }
    const name = opening[1];
    const low = name.toLowerCase();
    const tag = startTag(name, opening[2]);
    i = START_TAG.lastIndex;
    if (VOID_TAGS.has(low)) {
      put(tag);
      continue;
    }
    if (RAW_TAGS.has(low)) {
      const close = new RegExp(`</${low}\\s*>`, "gi");
      close.lastIndex = i;
      const found = close.exec(html);
      let body = html.slice(i, found ? found.index : html.length);
      i = found ? close.lastIndex : html.length;
      // The stylesheet the player adds for its own rules: empty, and outside the head.
      if (low === "style" && body === "" && depth === 1 && opening[2].trim() === "") continue;
      if ((low === "style" || low === "script") && body.length > FORMAT_RAW_MAX) body = `${body.slice(0, FORMAT_RAW_MAX)}\n/* ${(body.length - FORMAT_RAW_MAX).toLocaleString("en-US")} more characters not shown */\n`;
      put(`${tag}${body}</${name}>`);
      continue;
    }
    // An element that holds only a little text, or nothing, stays on one line.
    const next = html.indexOf("<", i);
    if (next >= 0 && html.slice(next, next + name.length + 3).toLowerCase() === `</${low}>`) {
      const text = tidy(html.slice(i, next));
      if (tag.length + text.length <= FORMAT_INLINE_MAX) {
        put(`${tag}${text}</${name}>`);
        i = next + name.length + 3;
        continue;
      }
    }
    put(tag);
    depth += 1;
  }
  if (cut) lines.push(FORMAT_HTML_CUT);
  return lines.join("\n");
}
