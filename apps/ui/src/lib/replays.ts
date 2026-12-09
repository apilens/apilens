// Session replay (ADR 0020): the list of recordings and the player. Pure helpers (URL state,
// labels, formats, the timeline's marks), unit-tested in replays.test.ts.
import type { QueryRange, RumReplay, RumReplayEvent } from "./identity";
import { projectHref } from "./routes";
import { DEFAULT_RUM_RANGE, RUM_RANGES, type RumQuery } from "./rum";

type Raw = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** The list's URL state: the same range and environment as Web vitals. */
export function parseReplaysQuery(raw: Raw): RumQuery {
  const range = one(raw.range);
  return { range: (RUM_RANGES as readonly string[]).includes(range) ? (range as QueryRange) : DEFAULT_RUM_RANGE, env: one(raw.env).slice(0, 64) };
}

/** The Session replay list with `change` applied to `q`. */
export function replaysHref(project: string, q: RumQuery = { range: DEFAULT_RUM_RANGE, env: "" }, change: Partial<RumQuery> = {}): string {
  const merged = { ...q, ...change };
  const p = new URLSearchParams();
  if (merged.range !== DEFAULT_RUM_RANGE) p.set("range", merged.range);
  if (merged.env) p.set("env", merged.env);
  const s = p.toString();
  return `${projectHref(project, "replays")}${s ? `?${s}` : ""}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whether `id` can name a recording: a RUM session id. */
export const isSessionId = (id: string): boolean => UUID.test(id);

/** One recording's player page. */
export function replayHref(project: string, sessionId: string): string {
  return projectHref(project, "replays", sessionId.toLowerCase());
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
