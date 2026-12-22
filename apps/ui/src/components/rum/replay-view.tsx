"use client";

import Link from "next/link";
import { Component, type Dispatch, type KeyboardEvent, type ReactNode, type Ref, type SetStateAction, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import "@rrweb/replay/dist/style.css";
import { formatBytes } from "@/lib/format";
import type { RumReplay, RumReplayDetail, RumReplayEvent } from "@/lib/identity";
import {
  type Box,
  CLICK_KIND_LABEL,
  type ClickKind,
  DEFAULT_REPLAY_PREFS,
  END_HINT,
  END_LABEL,
  NO_EXTRAS,
  PAUSE_LABEL,
  REPLAY_PREFS_KEY,
  REPLAY_SPEEDS,
  REPLAY_TYPE_HINT,
  REPLAY_TYPE_LABEL,
  REPLAY_ZOOMS,
  type RecorderEvent,
  type ReplayClick,
  type ReplayConsoleLine,
  type ReplayExtras,
  type ReplayNetworkCall,
  type ReplayNetworkPart,
  type ReplayPause,
  type ReplayPrefs,
  type ReplayPrivacy,
  type ReplaySpeed,
  type ReplayTab,
  type ReplayZoom,
  type TimelineItem,
  type ZoomedTrack,
  callFailed,
  clampOpening,
  clickKinds,
  clickTitle,
  currentAt,
  currentUrl,
  eventTitle,
  followScroll,
  formatClock,
  formatHtml,
  addCanvasFrames,
  type CanvasFrames,
  canvasFrameAt,
  hasFirstSnapshot,
  highlightBox,
  markTab,
  mergeExtras,
  nearClick,
  networkDetails,
  pageEvents,
  parseReplayPrefs,
  placeholderRules,
  recordingEndMs,
  replayClicks,
  replayClient,
  replayExtras,
  replayMarks,
  replaySegmentsPath,
  replayTabSearch,
  replaysHref,
  stageScale,
  timelineItems,
  trackTime,
  zoomAnchor,
  zoomScroll,
  zoomStep,
  zoomWindow,
} from "@/lib/replays";
import { traceHref } from "@/lib/traces";
import { CallTime } from "../when";
import { CopyValue } from "../copy-value";
import { PageHeader } from "../page-header";
// The visually hidden labels (st-sr-text) are the stream's: a direct visit loads no list first.
import "../stream/stream.css";
import "./rum.css";

/** How often a live recording is asked for new segments, and how many empty answers end the wait. */
const LIVE_POLL_MS = 5000;
const LIVE_EMPTY_POLLS = 12;
/** How far the "Back" button moves the recording. */
const BACK_MS = 10_000;
/** How far the scrubber's thumb stops short of each end of its track: half its width, as `.rp-marks` is inset. */
const TRACK_INSET_PX = 8;
/** How long the pointer's trail stays drawn. */
const TAIL_MS = 300;
/** How much wheel, with Ctrl or Cmd held over the scrubber, is one step of zoom: a pinch sends many small ones. */
const WHEEL_STEP_PX = 40;
/** How long "Copied" stays on the button. */
const COPIED_MS = 1500;

/** What the page uses of the recorder's player (`Replayer` of @rrweb/replay). */
interface Player {
  iframe: HTMLIFrameElement;
  play(timeOffset?: number): void;
  pause(timeOffset?: number): void;
  getCurrentTime(): number;
  getMetaData(): { startTime: number; endTime: number; totalTime: number };
  getMirror(): { getNode(id: number): Node | null };
  setConfig(config: { speed?: number; skipInactive?: boolean }): void;
  addEvent(event: RecorderEvent): void;
  on(event: string, handler: (payload?: unknown) => void): void;
  destroy(): void;
}

type Load = "loading" | "ready" | "empty" | "nosnapshot" | "failed";
interface Span {
  start: number;
  total: number;
}

const TABS: readonly { slug: ReplayTab; label: string }[] = [
  { slug: "timeline", label: "Timeline" },
  { slug: "clicks", label: "Clicks" },
  { slug: "console", label: "Console" },
  { slug: "network", label: "Network" },
];

/** A mark on the scrubber: a row of the timeline, and what its click turned out to be. */
type TrackMark = TimelineItem & { flag?: ClickKind };

async function readSegments(project: string, sessionId: string, from: number): Promise<{ events: RecorderEvent[]; next: number; more: boolean }> {
  const res = await fetch(replaySegmentsPath(project, sessionId, from), { cache: "no-store", headers: { accept: "application/json" } });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; segments?: { segment_id: number; events: unknown[] }[]; next?: number | null; code?: string; next_url?: string } | null;
  if (res.status === 401 && body?.code === "session_expired") {
    window.location.assign("/sign-in");
    throw new Error("session expired");
  }
  if (!body?.ok) throw new Error("segments read failed");
  const page = pageEvents(body.segments ?? [], from);
  return { ...page, more: typeof body.next === "number" };
}

// The speed and the skip setting last between recordings. Storage can be off or full: the choice
// then lasts for this page.
function readPrefs(): ReplayPrefs {
  try {
    return typeof window === "undefined" ? DEFAULT_REPLAY_PREFS : parseReplayPrefs(window.localStorage.getItem(REPLAY_PREFS_KEY));
  } catch {
    return DEFAULT_REPLAY_PREFS;
  }
}
function writePrefs(prefs: ReplayPrefs) {
  try {
    window.localStorage.setItem(REPLAY_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Not stored.
  }
}

const isElement = (n: unknown): n is Element => !!n && typeof (n as Element).getBoundingClientRect === "function" && (n as Element).isConnected;

/**
 * `/project/<project>/replays/<session>`: one session replay (ADR 0020). The recording plays in a
 * sandboxed frame (nothing in it runs); beside it, the session's page views, API calls and errors
 * and clicks in time order, and what the recording carries of the console and of the calls' headers
 * and bodies (ADR 0022). Choosing a row moves the recording to it. A recording still being made is
 * followed: new segments are appended as they arrive.
 */
export function ReplayView({ project, detail, startMs = 0, tab: openTab = "timeline" }: { project: string; detail: RumReplayDetail; startMs?: number; tab?: ReplayTab }) {
  const { replay, events } = detail;
  const api = useRef<PlayerHandle>(null);
  const [load, setLoad] = useState<Load>(replay.playable ? "loading" : "empty");
  const [time, setTime] = useState(0);
  const [span, setSpan] = useState<Span>({ start: Date.parse(replay.started_at), total: replay.duration_ms });
  const [live, setLive] = useState(replay.live);
  const [extras, setExtras] = useState<ReplayExtras>(NO_EXTRAS);
  const [tab, setTab] = useState<ReplayTab>(openTab);
  const tabsId = useId();

  const seek = (ms: number) => api.current?.seek(ms);
  // The tab is kept in the URL (`?tab=`) next to `?t=`, without a navigation.
  const choose = (next: ReplayTab) => {
    setTab(next);
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${replayTabSearch(window.location.search, next)}${window.location.hash}`);
    } catch {
      // The tab still changes; the URL keeps the old one.
    }
  };

  const marks = useMemo(() => replayMarks(events, new Date(span.start).toISOString(), new Date(span.start + span.total).toISOString()), [events, span.start, span.total]);
  const clicks = useMemo(() => replayClicks(extras), [extras]);
  const kinds = useMemo(() => clickKinds(clicks, extras.activity, span.start + span.total), [clicks, extras.activity, span.start, span.total]);
  // A recording still being made has no end yet.
  const endMs = replay.live ? undefined : recordingEndMs(replay.ended_at, span.start, span.total);
  const items = useMemo(() => timelineItems(marks, clicks, span.start, span.total, extras.pauses, endMs), [marks, clicks, span.start, span.total, extras.pauses, endMs]);
  const clickItems = useMemo(() => items.filter((it) => it.click !== undefined), [items]);
  const trackMarks = useMemo<TrackMark[]>(() => items.filter((m) => m.inside && m.kind !== "call" && m.kind !== "end").map((m) => (m.click !== undefined && kinds[m.click] ? { ...m, flag: kinds[m.click] } : m)), [items, kinds]);
  const current = currentAt(items, time);
  const currentClick = currentAt(clickItems, time);
  const details = useMemo(() => networkDetails(events, extras.network), [events, extras.network]);
  const calls = useMemo(() => events.flatMap((e, i) => (e.type === "resource" && marks[i] ? [{ event: e, mark: marks[i], detail: details[i] }] : [])), [events, marks, details]);
  // The end of the recording is a row, not something that happened in the session.
  const happened = items.length - (endMs === undefined ? 0 : 1);
  const counts: Record<ReplayTab, number> = { timeline: happened, clicks: clickItems.length, console: extras.console.length, network: calls.length };
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = TABS[(TABS.findIndex((x) => x.slug === tab) + step + TABS.length) % TABS.length].slug;
    choose(next);
    document.getElementById(`${tabsId}-${next}`)?.focus();
  };
  // A mark on the scrubber opens the tab that lists it, at its moment.
  const onMark = (m: TrackMark) => {
    choose(markTab(m.kind));
    seek(m.kind === "click" ? Math.max(0, m.offsetMs - CLICK_LEAD_MS) : m.offsetMs);
  };
  const onPoint = (click: ReplayClick | null, offsetMs = 0) => api.current?.highlight(click, offsetMs);
  const client = replayClient(replay);
  const ready = load === "ready";

  return (
    <div className="page rp">
      <Link className="rp-back" href={replaysHref(project)} prefetch={false}>
        ← Session replay
      </Link>
      <PageHeader title="Session replay" lead={replay.first_path || replay.first_view || "A recorded browser session"} badge={live ? <span className="rp-live">Live</span> : undefined} />
      <dl className="rp-made">
        <div>
          <dt>Session</dt>
          <dd>
            <CopyValue value={replay.session_id} label="session id" />
          </dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>
            <CallTime at={replay.started_at} />
          </dd>
        </div>
        <div>
          <dt>Recorded</dt>
          <dd title={REPLAY_TYPE_HINT[replay.replay_type]}>{REPLAY_TYPE_LABEL[replay.replay_type]}</dd>
        </div>
        {client ? (
          <div>
            <dt>Browser</dt>
            <dd>{client}</dd>
          </div>
        ) : null}
        {replay.environment ? (
          <div>
            <dt>Environment</dt>
            <dd>{replay.environment}</dd>
          </div>
        ) : null}
        {replay.release ? (
          <div>
            <dt>Release</dt>
            <dd>
              <code>{replay.release}</code>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Size</dt>
          <dd>{formatBytes(replay.size_bytes)}</dd>
        </div>
      </dl>

      <div className="rp-grid">
        <PlayerBoundary onError={() => setLoad("failed")}>
          <ReplayPlayer ref={api} project={project} replay={replay} startMs={startMs} load={load} time={time} span={span} url={currentUrl(extras.pages, span.start + time)} marks={trackMarks} privacy={extras.privacy} onLoad={setLoad} onTime={setTime} onSpan={setSpan} onExtras={setExtras} onLive={setLive} onMark={onMark} />
        </PlayerBoundary>

        <section className="rp-events" aria-label="Session events">
          <h2 className="rp-events__title">
            In this session
            <span className="rp-events__count">
              {replay.views} {replay.views === 1 ? "page view" : "page views"} · {replay.calls} {replay.calls === 1 ? "API call" : "API calls"} · {replay.errors} {replay.errors === 1 ? "error" : "errors"}
            </span>
          </h2>
          <div className="rp-tabs" role="tablist" aria-label="What happened in the session" onKeyDown={onTabKey}>
            {TABS.map((x) => (
              <button key={x.slug} type="button" role="tab" id={`${tabsId}-${x.slug}`} aria-controls={`${tabsId}-panel`} aria-selected={tab === x.slug} tabIndex={tab === x.slug ? 0 : -1} onClick={() => choose(x.slug)}>
                {x.label}
                <span className="rp-tabs__n">{counts[x.slug]}</span>
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
            {tab === "timeline" ? (
              happened === 0 ? (
                <p className="rp-note rp-note--flat">The browser sent no page views, calls, errors or clicks for this session.</p>
              ) : (
                <FollowList current={current}>
                  {items.map((it, i) =>
                    it.click !== undefined ? (
                      <ClickRow key={it.key} click={clicks[it.click]} kind={kinds[it.click]} item={it} ready={ready} on={i === current} onSeek={seek} onPoint={onPoint} />
                    ) : it.pause !== undefined ? (
                      <PauseRow key={it.key} pause={extras.pauses[it.pause]} offsetMs={it.offsetMs} inside={it.inside && ready} on={i === current} onSeek={seek} />
                    ) : it.kind === "end" ? (
                      <EndRow key={it.key} offsetMs={it.offsetMs} inside={it.inside && ready} on={i === current} onSeek={seek} />
                    ) : (
                      <EventRow key={it.key} project={project} event={events[it.event ?? 0]} kind={it.kind as keyof typeof KIND_LABEL} offsetMs={it.offsetMs} inside={it.inside && ready} on={i === current} onSeek={seek} />
                    ),
                  )}
                </FollowList>
              )
            ) : null}
            {tab === "clicks" ? (
              clickItems.length === 0 ? (
                <p className="rp-note rp-note--flat">{load === "loading" ? "Loading the recording…" : "The person clicked nothing while this was recorded."}</p>
              ) : (
                <FollowList current={currentClick}>
                  {clickItems.map((it, i) => (
                    <ClickRow key={it.key} click={clicks[it.click ?? 0]} kind={kinds[it.click ?? 0]} item={it} ready={ready} on={i === currentClick} onSeek={seek} onPoint={onPoint} />
                  ))}
                </FollowList>
              )
            ) : null}
            {tab === "console" ? <ConsolePanel lines={extras.console} start={span.start} total={span.total} time={time} ready={ready} loading={load === "loading"} onSeek={seek} /> : null}
            {tab === "network" ? <NetworkPanel project={project} calls={calls} recorded={extras.network.length} time={time} ready={ready} onSeek={seek} /> : null}
          </div>
          {detail.events_capped && (tab === "timeline" || tab === "network") ? <p className="rp-note rp-note--flat">Only the session’s first events are listed.</p> : null}
        </section>
      </div>
    </div>
  );
}

/** Keeps a throw inside the player from taking the page down: the session's events stay beside it. */
class PlayerBoundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError();
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="rp-player" aria-label="Recording">
        <div className="rp-stage">
          <p className="rp-note">The player hit a problem and stopped. Reload the page to try again. The timeline, console and network are still available.</p>
        </div>
      </section>
    );
  }
}

/** What the rows beside the player ask of it. */
interface PlayerHandle {
  seek(ms: number): void;
  /** Draws a box over the control `click` landed on, `offsetMs` into the recording; null removes it. */
  highlight(click: ReplayClick | null, offsetMs?: number): void;
}

interface PlayerProps {
  ref: Ref<PlayerHandle>;
  project: string;
  replay: RumReplay;
  startMs: number;
  load: Load;
  time: number;
  span: Span;
  /** The address of the page the recording is on. */
  url: string;
  marks: TrackMark[];
  privacy?: ReplayPrivacy;
  onLoad: Dispatch<SetStateAction<Load>>;
  onTime: Dispatch<SetStateAction<number>>;
  onSpan: Dispatch<SetStateAction<Span>>;
  onExtras: Dispatch<SetStateAction<ReplayExtras>>;
  onLive: Dispatch<SetStateAction<boolean>>;
  onMark: (mark: TrackMark) => void;
}

/** The recording and its controls. It reads the segments, and tells the page what they carry and where playback is. */
function ReplayPlayer({ ref, project, replay, startMs, load, time, span, url, marks, privacy, onLoad, onTime, onSpan, onExtras, onLive, onMark }: PlayerProps) {
  // Where to open the recording (`?t=`), until it is reached or the reader moves the player.
  const opening = useRef(startMs);
  const card = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const player = useRef<Player | null>(null);
  const size = useRef({ width: 0, height: 0 });
  const prefs = useRef<ReplayPrefs>(DEFAULT_REPLAY_PREFS);
  // `playing` as timers and listeners see it, and the seek that has not landed yet.
  const running = useRef(false);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<ReplaySpeed>(DEFAULT_REPLAY_PREFS.speed);
  const [skip, setSkip] = useState(DEFAULT_REPLAY_PREFS.skip);
  const [skipping, setSkipping] = useState(false);
  const [trouble, setTrouble] = useState(false);
  const [canFull, setCanFull] = useState(false);
  const [full, setFull] = useState(false);
  const [hover, setHover] = useState<{ x: number; ms: number } | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  // The pictures the recorder took of canvases, and which one each canvas element shows now.
  const frames = useRef<CanvasFrames>(new Map());
  const painted = useRef(new WeakMap<Element, string>());
  const [page, setPage] = useState<{ html: string; at: number } | null>(null);
  // The scrubber's zoom, for this visit only. Enlarged, it scrolls sideways inside `scroller`.
  const track = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<ReplayZoom>(1);
  const [scroll, setScroll] = useState(0);
  // What the next zoom holds still, the playhead as the scrubber last followed it, and a seek it has yet to follow.
  const anchor = useRef<{ ms: number; x: number } | null>(null);
  const seen = useRef(0);
  const moved = useRef(false);

  const setRunning = useCallback((on: boolean) => {
    running.current = on;
    setPlaying(on);
    if (!on) setSkipping(false);
  }, []);

  // Fit the recorded viewport into the stage, whatever size the page was recorded at. The stage
  // takes the page's proportions (`--rp-w`, `--rp-h`), so a phone's recording is not a sliver.
  const fit = useCallback(() => {
    const el = stage.current;
    const wrapper = el?.querySelector<HTMLElement>(".replayer-wrapper");
    const { width, height } = size.current;
    if (!el || !wrapper || !width || !height) return;
    wrapper.style.transform = `translate(-50%, -50%) scale(${stageScale(el.clientWidth, el.clientHeight, width, height)})`;
    wrapper.style.width = `${width}px`;
    wrapper.style.height = `${height}px`;
  }, []);

  useEffect(() => {
    const saved = readPrefs();
    prefs.current = saved;
    setSpeed(saved.speed);
    setSkip(saved.skip);
  }, []);

  useEffect(() => {
    if (!replay.playable) return;
    let gone = false;
    let poll: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    let ready = false;

    const sync = () => {
      const p = player.current;
      if (!p) return;
      const meta = p.getMetaData();
      onSpan({ start: meta.startTime, total: meta.totalTime });
    };
    // Opens at `?t=` once the segments loaded so far reach it. `t` counts from the recording's
    // start as the list knows it; the player counts from its first event. With everything loaded
    // (`all`), a moment past the end is the end.
    const open = (all = false) => {
      const p = player.current;
      if (!p || opening.current <= 0) return;
      const meta = p.getMetaData();
      const to = opening.current + Date.parse(replay.started_at) - meta.startTime;
      if (!(to > 0)) opening.current = 0;
      else if (to <= meta.totalTime || all) {
        opening.current = 0;
        const at = clampOpening(to, meta.totalTime);
        p.pause(at);
        onTime(at);
      }
    };
    const append = (list: RecorderEvent[]) => {
      const p = player.current;
      if (!p || list.length === 0) return;
      const at = p.getMetaData().totalTime;
      for (const e of list) p.addEvent(e);
      addCanvasFrames(frames.current, list);
      onExtras((x) => mergeExtras(x, replayExtras(list)));
      sync();
      open();
      // A recording that had played to its end goes on with what just arrived.
      if (ended) {
        ended = false;
        p.play(at);
        setRunning(true);
      }
    };

    (async () => {
      try {
        const [{ Replayer }, first] = await Promise.all([import("@rrweb/replay"), readSegments(project, replay.session_id, 0)]);
        if (gone || !stage.current) return;
        let events = first.events;
        let next = first.next;
        let more = first.more;
        // The player needs the first snapshot before anything else: read on until it is there.
        while (!hasFirstSnapshot(events) && more) {
          const page = await readSegments(project, replay.session_id, next);
          if (gone || !stage.current) return;
          events = [...events, ...page.events];
          more = page.more && page.next > next;
          next = page.next;
        }
        const found = replayExtras(events);
        onExtras(found);
        if (events.length < 2) {
          onLoad("empty");
          return;
        }
        // Everything is loaded and nothing more will come: the player would only throw on it.
        if (!hasFirstSnapshot(events) && !replay.live) {
          onLoad("nosnapshot");
          return;
        }
        // The player draws a canvas only with script allowed in its frame, so it is left off: the
        // recorded pictures are painted by this page instead (see the clock below).
        frames.current = addCanvasFrames(new Map(), events);
        const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        // The canvas tail takes a colour, not a var(): the theme's accent, else the stage's text colour.
        const look = getComputedStyle(stage.current);
        const accent = look.getPropertyValue("--accent").trim() || look.color;
        const p = new Replayer(events as never, { root: stage.current, skipInactive: prefs.current.skip, speed: prefs.current.speed, mouseTail: calm ? false : { duration: TAIL_MS, lineWidth: 2, strokeStyle: accent }, showWarning: false, blockClass: "apilens-block", insertStyleRules: placeholderRules(found.privacy) }) as unknown as Player;
        player.current = p;
        p.on("resize", (d) => {
          size.current = d as { width: number; height: number };
          stage.current?.style.setProperty("--rp-w", String(size.current.width));
          stage.current?.style.setProperty("--rp-h", String(size.current.height));
          fit();
        });
        p.on("finish", () => {
          ended = true;
          setRunning(false);
        });
        // The player runs through idle stretches at many times the speed: said over the stage.
        p.on("skip-start", () => setSkipping(true));
        p.on("skip-end", () => setSkipping(false));
        sync();
        p.pause(0);
        open();
        ready = true;
        onLoad("ready");

        while (more && !gone) {
          const page = await readSegments(project, replay.session_id, next);
          if (gone) return;
          append(page.events);
          more = page.more && page.next > next;
          next = page.next;
        }
        if (!replay.live) {
          open(true);
          return;
        }
        // Follow a recording while it is being made.
        let empty = 0;
        const tick = async () => {
          if (gone) return;
          try {
            const page = await readSegments(project, replay.session_id, next);
            if (gone) return;
            empty = page.events.length > 0 ? 0 : empty + 1;
            append(page.events);
            next = page.next;
          } catch {
            empty += 1;
          }
          if (empty >= LIVE_EMPTY_POLLS) onLive(false);
          else poll = setTimeout(tick, LIVE_POLL_MS);
        };
        poll = setTimeout(tick, LIVE_POLL_MS);
      } catch {
        if (gone) return;
        // What is loaded still plays.
        if (ready) setTrouble(true);
        else onLoad("failed");
      }
    })();

    return () => {
      gone = true;
      if (poll) clearTimeout(poll);
      if (pending.current) clearTimeout(pending.current);
      try {
        player.current?.destroy();
      } catch {
        // The stage is already gone.
      }
      player.current = null;
    };
  }, [project, replay.session_id, replay.playable, replay.live, replay.started_at, fit, setRunning, onLoad, onTime, onSpan, onExtras, onLive]);

  // The clock follows the player.
  useEffect(() => {
    if (load !== "ready") return;
    const id = setInterval(() => {
      const p = player.current;
      if (!p) return;
      onTime(Math.min(Math.max(0, p.getCurrentTime()), p.getMetaData().totalTime));
      // Each recorded canvas shows the last picture taken of it by now, as its background: set from
      // here, so nothing has to run in the frame. An element the player rebuilt is painted again.
      const now = p.getMetaData().startTime + p.getCurrentTime();
      for (const [id, list] of frames.current) {
        const el = p.getMirror().getNode(id);
        if (!el || el.nodeType !== 1 || (el as Element).tagName.toLowerCase() !== "canvas") continue;
        const url = canvasFrameAt(list, now)?.url ?? "";
        if ((painted.current.get(el as Element) ?? "") === url) continue;
        painted.current.set(el as Element, url);
        const style = (el as HTMLElement).style;
        if (url) style.setProperty("background", `url("${url}") 0 0 / 100% 100% no-repeat`, "important");
        else style.removeProperty("background");
      }
    }, 200);
    return () => clearInterval(id);
  }, [load, onTime]);

  useEffect(() => {
    const el = stage.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  // A hidden tab's timers are slowed and the recording would run on unseen: it stops, and stays
  // stopped when the reader comes back.
  useEffect(() => {
    const onHide = () => {
      if (!document.hidden || !running.current) return;
      try {
        player.current?.pause();
      } catch {
        // Nothing to stop.
      }
      setRunning(false);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [setRunning]);

  useEffect(() => {
    setCanFull(document.fullscreenEnabled === true);
    const onChange = () => setFull(document.fullscreenElement !== null && document.fullscreenElement === card.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // Moves the recording. The player would go on fast-forwarding from a seek made inside an idle
  // stretch, so skipping is off while it lands and the reader's setting comes back after. The move
  // itself waits a tick, and a newer one replaces it: a drag of the scrubber ends where it was let go.
  const seek = (ms: number) => {
    const p = player.current;
    if (!p) return;
    const to = Math.min(Math.max(0, ms), span.total);
    opening.current = 0;
    moved.current = true;
    onTime(to);
    setSkipping(false);
    setBox(null);
    if (pending.current) clearTimeout(pending.current);
    pending.current = setTimeout(() => {
      pending.current = undefined;
      if (player.current !== p) return;
      try {
        p.setConfig({ skipInactive: false });
        if (running.current) p.play(to);
        else p.pause(to);
        p.setConfig({ skipInactive: prefs.current.skip });
        setTrouble(false);
      } catch {
        setTrouble(true);
      }
    }, 0);
  };
  const toggle = () => {
    const p = player.current;
    if (!p) return;
    opening.current = 0;
    try {
      if (playing) {
        p.pause();
        // Out of a fast-forward: playing again starts at the chosen speed.
        p.setConfig({ skipInactive: false });
        p.setConfig({ skipInactive: prefs.current.skip });
        setRunning(false);
        return;
      }
      // Played to the end: start again.
      p.play(time >= span.total - 50 ? 0 : time);
      setRunning(true);
    } catch {
      setTrouble(true);
    }
  };
  const remember = (next: ReplayPrefs) => {
    prefs.current = next;
    writePrefs(next);
  };
  // The player takes a new speed cleanly only while it is stopped.
  const changeSpeed = (s: ReplaySpeed) => {
    setSpeed(s);
    remember({ ...prefs.current, speed: s });
    const p = player.current;
    if (!p) return;
    try {
      if (!running.current) {
        p.setConfig({ speed: s });
        return;
      }
      const at = p.getCurrentTime();
      p.pause(at);
      p.setConfig({ speed: s });
      p.play(at);
      setSkipping(false);
    } catch {
      setTrouble(true);
    }
  };
  const changeSkip = (on: boolean) => {
    setSkip(on);
    remember({ ...prefs.current, skip: on });
    player.current?.setConfig({ skipInactive: on });
    if (!on) setSkipping(false);
  };
  const toggleFull = () => {
    try {
      const done = document.fullscreenElement ? document.exitFullscreen() : card.current?.requestFullscreen();
      done?.catch(() => undefined);
    } catch {
      // The browser refused: the player stays as it is.
    }
  };
  // The control a click landed on, boxed on the stage. Only near the click's moment: at any other
  // the frame holds a different page. The recorder's id finds the element; its selector is the fallback.
  const highlight = (click: ReplayClick | null, offsetMs = 0) => {
    const p = player.current;
    const el = stage.current;
    if (!click || !p || !el || !nearClick(time, offsetMs)) {
      setBox(null);
      return;
    }
    try {
      const frame = p.iframe;
      let node: unknown = click.nodeId ? p.getMirror().getNode(click.nodeId) : null;
      if (!isElement(node) && click.selector) node = frame.contentDocument?.querySelector(click.selector);
      if (!isElement(node)) {
        setBox(null);
        return;
      }
      const page = frame.getBoundingClientRect();
      const around = el.getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      setBox(rect.width || rect.height ? highlightBox(rect, frame.offsetWidth ? page.width / frame.offsetWidth : 1, { left: page.left - around.left, top: page.top - around.top }) : null);
    } catch {
      setBox(null);
    }
  };
  useImperativeHandle(ref, () => ({ seek, highlight }));

  // The page as the player has it at this moment, as text. Playback stops: the page would move on under the reader.
  const viewHtml = () => {
    const p = player.current;
    if (!p) return;
    let html = "";
    let at = time;
    try {
      if (running.current) {
        p.pause();
        p.setConfig({ skipInactive: false });
        p.setConfig({ skipInactive: prefs.current.skip });
        setRunning(false);
      }
      at = Math.min(Math.max(0, p.getCurrentTime()), span.total);
      html = formatHtml(p.iframe.contentDocument?.documentElement.outerHTML ?? "");
    } catch {
      // Shown as a page that could not be read.
    }
    setPage({ html, at });
  };

  const ready = load === "ready";
  const lane = (): ZoomedTrack => ({ totalMs: span.total, view: scroller.current?.clientWidth ?? 0, zoom, inset: TRACK_INSET_PX });
  // Changes the zoom around `at` (a moment, and where it shows): the playhead when not given.
  const zoomTo = (next: ReplayZoom, at?: { ms: number; x: number }) => {
    const el = scroller.current;
    if (!el || next === zoom || !ready) return;
    anchor.current = at ?? zoomAnchor(lane(), zoom === 1 ? 0 : el.scrollLeft, time);
    setZoom(next);
  };
  // Ctrl or Cmd with the wheel over the scrubber zooms around the pointer.
  const onWheelZoom = useRef<(by: 1 | -1, clientX: number) => void>(() => undefined);
  onWheelZoom.current = (by, clientX) => {
    const el = scroller.current;
    if (!el || !(span.total > 0)) return;
    const x = clientX - el.getBoundingClientRect().left;
    const left = zoom === 1 ? 0 : el.scrollLeft;
    zoomTo(zoomStep(zoom, by), { ms: trackTime(left + x, el.clientWidth * zoom, span.total, TRACK_INSET_PX), x });
  };
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    let sum = 0;
    // Not passive: the browser would zoom the whole page.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      sum += e.deltaMode === 0 ? e.deltaY : e.deltaY * WHEEL_STEP_PX;
      if (Math.abs(sum) < WHEEL_STEP_PX) return;
      const by = sum < 0 ? 1 : -1;
      sum = 0;
      onWheelZoom.current(by, e.clientX);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  // The scrubber has its new width: put what the zoom was made around back where it was.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of zoom moves it.
  useLayoutEffect(() => {
    const el = scroller.current;
    const at = anchor.current;
    anchor.current = null;
    if (!el || !at) return;
    el.scrollLeft = zoom === 1 ? 0 : zoomScroll(lane(), at.ms, at.x);
    setScroll(el.scrollLeft);
  }, [zoom]);
  // An enlarged scrubber keeps the playhead in view as it plays and after a seek.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the playhead is what it follows.
  useEffect(() => {
    const el = scroller.current;
    const prev = seen.current;
    const seeked = moved.current;
    seen.current = time;
    moved.current = false;
    if (!el || zoom === 1) return;
    const to = followScroll(lane(), el.scrollLeft, time, prev, seeked);
    if (to !== el.scrollLeft) el.scrollLeft = to;
  }, [time, zoom]);
  const shown = zoom > 1 ? zoomWindow(lane(), scroll) : null;

  return (
    <section className={`rp-player${full ? " is-full" : ""}`} aria-label="Recording" ref={card}>
      {ready && url ? (
        <p className="rp-url" title={url}>
          <span className="st-sr-text">Page: </span>
          {url}
        </p>
      ) : null}
      <div className="rp-stage" ref={stage}>
        {load === "loading" ? <p className="rp-note">Loading the recording…</p> : null}
        {load === "failed" ? <p className="rp-note">The recording couldn’t be loaded just now. Reload the page to try again.</p> : null}
        {load === "empty" ? <p className="rp-note">This recording can’t be played: its first segment, or one in the middle, never arrived. The session’s events are still listed.</p> : null}
        {load === "nosnapshot" ? <p className="rp-note">This recording is missing its first snapshot, so it cannot be played. The timeline, console and network are still available.</p> : null}
        {box ? <div className="rp-hl" style={box} aria-hidden="true" /> : null}
        {ready && skipping ? <span className="rp-skip">Skipping idle time</span> : null}
        {ready && trouble ? (
          <p className="rp-trouble" role="status">
            Playback hit a problem. Try seeking to another point.
          </p>
        ) : null}
      </div>
      <div className="rp-bar">
        <button type="button" className="rp-btn" onClick={toggle} disabled={!ready} aria-label={playing ? "Pause" : "Play"}>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="currentColor">
            {playing ? <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /> : <path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z" />}
          </svg>
        </button>
        <button type="button" className="rp-btn" onClick={() => seek(time - BACK_MS)} disabled={!ready} aria-label="Back 10 s" title="Back 10 s">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </button>
        <div
          className={`rp-track${zoom > 1 ? " is-zoomed" : ""}`}
          ref={track}
          onPointerMove={(e) => {
            if (!ready || !(span.total > 0)) return;
            const r = e.currentTarget.getBoundingClientRect();
            // The scrubber is `zoom` times as wide as the part of it that shows, and scrolled.
            const width = r.width * zoom;
            const left = zoom === 1 ? 0 : (scroller.current?.scrollLeft ?? 0);
            const x = e.clientX - r.left + left;
            setHover({ x: Math.min(Math.max(TRACK_INSET_PX, x), width - TRACK_INSET_PX) - left, ms: trackTime(x, width, span.total, TRACK_INSET_PX) });
          }}
          onPointerLeave={() => setHover(null)}
        >
          <div className="rp-scroll" ref={scroller} onScroll={(e) => setScroll(e.currentTarget.scrollLeft)}>
            <div className="rp-lane" style={zoom > 1 ? { width: `${zoom * 100}%` } : undefined}>
              <input type="range" className="rp-range" min={0} max={Math.max(1, span.total)} step={100} value={Math.min(time, span.total)} disabled={!ready} onChange={(e) => seek(Number(e.target.value))} aria-label="Position in the recording" aria-valuetext={`${formatClock(time)} of ${formatClock(span.total)}`} />
              {/* For the pointer only: the same moments are rows beside the player. */}
              <div className="rp-marks" aria-hidden="true">
                {span.total > 0 ? marks.map((m) => <button key={m.key} type="button" tabIndex={-1} className={`rp-mark rp-mark--${m.kind}${m.flag ? ` rp-mark--${m.flag}` : ""}`} style={{ left: `${(m.offsetMs / span.total) * 100}%` }} disabled={!ready} onClick={() => onMark(m)} />) : null}
              </div>
            </div>
          </div>
          {hover ? (
            <span className="rp-tip" style={{ left: hover.x }} aria-hidden="true">
              {formatClock(hover.ms)}
            </span>
          ) : null}
        </div>
        <div className="rp-zoom" role="group" aria-label="Timeline zoom">
          <button type="button" className="rp-btn" onClick={() => zoomTo(zoomStep(zoom, -1))} disabled={!ready} aria-disabled={zoom === REPLAY_ZOOMS[0]} aria-label="Zoom out" title="Zoom out of the timeline">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M6 12h12" />
            </svg>
          </button>
          <span className="rp-zoom__n" aria-live="polite" title={shown ? `Showing ${formatClock(shown.fromMs)} to ${formatClock(shown.toMs)}` : "The whole recording"}>
            <span className="st-sr-text">Timeline zoom </span>
            {zoom}x
          </span>
          <button type="button" className="rp-btn" onClick={() => zoomTo(zoomStep(zoom, 1))} disabled={!ready} aria-disabled={zoom === REPLAY_ZOOMS[REPLAY_ZOOMS.length - 1]} aria-label="Zoom in" title="Zoom in to the timeline (or Ctrl or Cmd with the wheel)">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M6 12h12M12 6v12" />
            </svg>
          </button>
        </div>
        <span className="rp-clock">
          {formatClock(time)} / {formatClock(span.total)}
        </span>
        <label className="rp-opt">
          <span className="st-sr-text">Speed</span>
          <select value={speed} onChange={(e) => changeSpeed(Number(e.target.value) as ReplaySpeed)} disabled={!ready}>
            {REPLAY_SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
        </label>
        <label className="rp-opt" title="Jump over stretches where the person did nothing">
          <input type="checkbox" checked={skip} onChange={(e) => changeSkip(e.target.checked)} disabled={!ready} />
          Skip idle
        </label>
        <button type="button" className="rp-btn rp-btn--text" onClick={viewHtml} disabled={!ready} title="Show the HTML of the page at this moment">
          View HTML
        </button>
        {canFull ? (
          <button type="button" className="rp-btn" onClick={toggleFull} aria-label={full ? "Exit full screen" : "Full screen"} title={full ? "Exit full screen" : "Full screen"}>
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              {full ? <path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3" /> : <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" />}
            </svg>
          </button>
        ) : null}
      </div>
      {ready ? <PrivacyNote privacy={privacy} /> : null}
      {page ? <HtmlDialog html={page.html} at={page.at} onClose={() => setPage(null)} /> : null}
    </section>
  );
}

/**
 * The HTML of the replayed page at one moment, as text to read and copy. A native modal dialog:
 * focus stays inside it, Escape closes it, and focus goes back to the control that opened it.
 */
function HtmlDialog({ html, at, onClose }: { html: string; at: number; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [said, setSaid] = useState("");
  const titleId = useId();
  const noteId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  useEffect(() => {
    if (!said) return;
    const id = setTimeout(() => setSaid(""), COPIED_MS);
    return () => clearTimeout(id);
  }, [said]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(html);
      setSaid("Copied");
    } catch {
      setSaid("Could not copy");
    }
  };
  return (
    <dialog ref={ref} className="rp-html" aria-labelledby={titleId} aria-describedby={noteId} onClose={onClose}>
      <div className="rp-html__in">
        <h2 id={titleId} className="rp-html__title">
          Page HTML at {formatClock(at)}
        </h2>
        <p id={noteId} className="rp-html__note">
          Text and inputs appear as they were recorded, so masked content stays masked.
        </p>
        {html ? (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls is reached with the keyboard.
          <pre className="rp-html__code" tabIndex={0} aria-label="HTML of the page">
            {html}
          </pre>
        ) : (
          <p className="rp-html__note">The page’s HTML could not be read at this moment.</p>
        )}
        <div className="rp-html__row">
          <span className="st-sr-text" role="status">
            {said}
          </span>
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={copy} disabled={!html}>
            {said || "Copy"}
          </button>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => ref.current?.close()}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}

/**
 * A list that keeps its current row in view while the recording plays, until the reader scrolls it
 * themselves. From then on it stays where they put it, and offers "Jump to current" while the
 * current row is out of view; that follows again.
 */
function FollowList({ current, children }: { current: number; children: ReactNode }) {
  const list = useRef<HTMLOListElement>(null);
  const [follow, setFollow] = useState(true);
  const [away, setAway] = useState(false);
  // How far the current row is outside the list: negative above it, positive below, 0 in view.
  const gap = useCallback(() => {
    const el = list.current;
    const row = el?.querySelector<HTMLElement>(":scope > .on");
    if (!el || !row) return 0;
    const around = el.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    return r.top < around.top ? r.top - around.top : r.bottom > around.bottom ? r.bottom - around.bottom : 0;
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `current` is what moves the row.
  useEffect(() => {
    if (follow && list.current) list.current.scrollTop += gap();
    else setAway(gap() !== 0);
  }, [current, follow, gap]);
  const own = () => setFollow(false);
  return (
    <div className="rp-follow">
      <ol
        className="rp-list"
        ref={list}
        onWheel={own}
        onTouchMove={own}
        onKeyDown={(e) => {
          if (SCROLL_KEYS.includes(e.key)) own();
        }}
        // On the list itself, not a row: its scrollbar.
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) own();
        }}
        onScroll={() => {
          if (!follow) setAway(gap() !== 0);
        }}
      >
        {children}
      </ol>
      {!follow && away ? (
        <button type="button" className="rp-jump" onClick={() => setFollow(true)}>
          Jump to current
        </button>
      ) : null}
    </div>
  );
}

const SCROLL_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"];

const KIND_LABEL = { view: "Page view", call: "API call", failed: "Failed call", error: "Error" } as const;

/** One event of the session: choosing it moves the recording to that moment. */
function EventRow({ project, event: e, kind, offsetMs, inside, on, onSeek }: { project: string; event: RumReplayEvent; kind: keyof typeof KIND_LABEL; offsetMs: number; inside: boolean; on: boolean; onSeek: (ms: number) => void }) {
  const meta = e.type === "resource" ? [e.status_code ? String(e.status_code) : "no response", e.duration_ms !== undefined ? `${Math.round(e.duration_ms)} ms` : "", e.url_host ?? ""].filter(Boolean).join(" · ") : e.type === "error" ? (e.handled ? "handled" : "unhandled") : e.view_name !== e.view_path ? e.view_name : "";
  return (
    <li className={`rp-ev rp-ev--${kind}${on ? " on" : ""}`}>
      <button type="button" className="rp-ev__go" onClick={() => onSeek(offsetMs)} disabled={!inside} title={inside ? "Move the recording here" : "Not in the recording"}>
        <span className="rp-ev__at">{offsetMs >= 0 ? formatClock(offsetMs) : "before"}</span>
        <i className={`rp-mark rp-mark--${kind}`} aria-hidden="true" />
        <span className="rp-ev__what">
          <span className="st-sr-text">{KIND_LABEL[kind]}: </span>
          <span className="rp-ev__title">{eventTitle(e)}</span>
          {meta ? <span className="rp-ev__meta">{meta}</span> : null}
        </span>
      </button>
      {e.type === "resource" && e.trace_id ? (
        <Link className="rp-ev__trace" href={traceHref(project, e.trace_id)} prefetch={false}>
          Trace
        </Link>
      ) : null}
    </li>
  );
}

/** One click of the person: choosing it moves the recording to just before it, and pointing at it shows the control in the player. */
function ClickRow({ click, kind, item, ready, on, onSeek, onPoint }: { click: ReplayClick; kind?: ClickKind; item: TimelineItem; ready: boolean; on: boolean; onSeek: (ms: number) => void; onPoint: (click: ReplayClick | null, offsetMs?: number) => void }) {
  const inside = item.inside && ready;
  const title = clickTitle(click);
  const point = () => (inside ? onPoint(click, item.offsetMs) : undefined);
  const leave = () => onPoint(null);
  return (
    <li className={`rp-ev rp-ev--click${on ? " on" : ""}`} onMouseEnter={point} onMouseLeave={leave} onFocus={point} onBlur={leave}>
      <button type="button" className="rp-ev__go" onClick={() => onSeek(Math.max(0, item.offsetMs - CLICK_LEAD_MS))} disabled={!inside} title={inside ? "Move the recording here" : "Not in the recording"}>
        <span className="rp-ev__at">{item.offsetMs >= 0 ? formatClock(item.offsetMs) : "before"}</span>
        <i className={`rp-mark rp-mark--click${kind ? ` rp-mark--${kind}` : ""}`} aria-hidden="true" />
        <span className="rp-ev__what">
          <span className="st-sr-text">Click: </span>
          <span className="rp-ev__title">{title}</span>
          <span className="rp-ev__meta">{click.selector && title !== click.selector ? `Click · ${click.selector}` : "Click"}</span>
        </span>
        {kind ? <span className={`rp-kind rp-kind--${kind}`}>{CLICK_KIND_LABEL[kind]}</span> : null}
      </button>
    </li>
  );
}

/** A moment the recorder paused. What follows in the recording begins with a fresh snapshot. */
function PauseRow({ pause, offsetMs, inside, on, onSeek }: { pause: ReplayPause; offsetMs: number; inside: boolean; on: boolean; onSeek: (ms: number) => void }) {
  return (
    <li className={`rp-ev rp-ev--pause${on ? " on" : ""}`}>
      <button type="button" className="rp-ev__go" onClick={() => onSeek(offsetMs)} disabled={!inside} title={inside ? "Move the recording here" : "Not in the recording"}>
        <span className="rp-ev__at">{offsetMs >= 0 ? formatClock(offsetMs) : "before"}</span>
        <i className="rp-mark rp-mark--pause" aria-hidden="true" />
        <span className="rp-ev__what">
          <span className="rp-ev__title">{PAUSE_LABEL[pause.reason]}</span>
          {pause.count ? <span className="rp-ev__meta">{pause.count.toLocaleString("en-US")} elements</span> : null}
        </span>
      </button>
    </li>
  );
}

/** Where the recording stops. Not when the person left: only the last thing the recorder sent. */
function EndRow({ offsetMs, inside, on, onSeek }: { offsetMs: number; inside: boolean; on: boolean; onSeek: (ms: number) => void }) {
  return (
    <li className={`rp-ev rp-ev--end${on ? " on" : ""}`}>
      <button type="button" className="rp-ev__go" onClick={() => onSeek(offsetMs)} disabled={!inside} title={END_HINT}>
        <span className="rp-ev__at">{formatClock(offsetMs)}</span>
        <i className="rp-mark rp-mark--end" aria-hidden="true" />
        <span className="rp-ev__what">
          <span className="rp-ev__title">{END_LABEL}</span>
          <span className="rp-ev__meta">{END_HINT}</span>
        </span>
      </button>
    </li>
  );
}

/**
 * What the recording replaced before it left the browser, and how the app changes that. Without it
 * a masked page reads as a broken one: rows of asterisks and empty boxes where the app shows text
 * and pictures.
 */
function PrivacyNote({ privacy }: { privacy?: ReplayPrivacy }) {
  if (!privacy) return null;
  const hidden = [privacy.maskAllText ? "text is recorded as asterisks" : "", privacy.maskAllInputs && !privacy.maskAllText ? "what people type is recorded as asterisks" : "", privacy.blockAllMedia ? "images, icons and video are recorded as empty boxes" : ""].filter(Boolean);
  if (hidden.length === 0) return null;
  const off = [privacy.maskAllText ? "maskAllText: false" : "", privacy.maskAllInputs && !privacy.maskAllText ? "maskAllInputs: false" : "", privacy.blockAllMedia ? "blockAllMedia: false" : ""].filter(Boolean).join(", ");
  const said = hidden.join(" and ");
  return (
    <p className="rp-privacy">
      <strong>This is not what the person saw.</strong> {said.charAt(0).toUpperCase() + said.slice(1)}, the SDK’s privacy default{privacy.unmask ? ", except in the parts the app chose to show" : ""}; layout, clicks and scrolling are as they happened.{" "}
      {privacy.maskAllText && !privacy.unmask ? <>To show only safe parts, such as menus and buttons, name them: <code>replay({'{ unmask: ".menu, .btn" }'})</code>. </> : null}
      To record the page as shown: <code>replay({`{ ${off} }`})</code>. A canvas is recorded only when the app asks for it, as a picture twice a second.
    </p>
  );
}

/** How long before a click the recording is moved to, so the click itself is seen. */
const CLICK_LEAD_MS = 400;

/** What the page wrote to the console while it was recorded. */
function ConsolePanel({ lines, start, total, time, ready, loading, onSeek }: { lines: ReplayConsoleLine[]; start: number; total: number; time: number; ready: boolean; loading: boolean; onSeek: (ms: number) => void }) {
  const rows = useMemo(() => lines.map((l) => ({ line: l, offsetMs: l.at - start })), [lines, start]);
  const current = currentAt(rows, time);
  if (rows.length === 0) {
    return (
      <p className="rp-note rp-note--flat">
        {loading ? "Loading the recording…" : "No console output in this recording. The browser SDK records it only when the app asks for it: "}
        {loading ? null : <code>replay({"{ console: true }"})</code>}
        {loading ? null : "."}
      </p>
    );
  }
  return (
    <ol className="rp-list">
      {rows.map(({ line, offsetMs }, i) => {
        const inside = ready && offsetMs >= 0 && offsetMs <= total;
        return (
          <li key={`${line.at}-${i}`} className={`rp-ev rp-log rp-log--${line.level}${i === current ? " on" : ""}`}>
            <button type="button" className="rp-ev__go" onClick={() => onSeek(offsetMs)} disabled={!inside} title={inside ? "Move the recording here" : "Not in the recording"}>
              <span className="rp-ev__at">{offsetMs >= 0 ? formatClock(offsetMs) : "before"}</span>
              <span className="rp-log__level">{line.level}</span>
              <span className="rp-log__text">{line.message}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

interface CallRow {
  event: RumReplayEvent;
  mark: { offsetMs: number; inside: boolean };
  detail?: ReplayNetworkCall;
}

/** The session's API calls, each with the headers and bodies the recording carries for it. */
function NetworkPanel({ project, calls, recorded, time, ready, onSeek }: { project: string; calls: CallRow[]; recorded: number; time: number; ready: boolean; onSeek: (ms: number) => void }) {
  const [open, setOpen] = useState(-1);
  const current = currentAt(
    calls.map((c) => c.mark),
    time,
  );
  if (calls.length === 0) return <p className="rp-note rp-note--flat">The browser reported no API calls for this session.</p>;
  return (
    <>
      <ol className="rp-list">
        {calls.map(({ event: e, mark, detail }, i) => {
          const inside = mark.inside && ready;
          const failed = callFailed(e);
          return (
            <li key={`${e.timestamp}-${i}`} className={`rp-call${i === current ? " on" : ""}`}>
              <div className="rp-ev">
                <button type="button" className="rp-ev__go" onClick={() => onSeek(mark.offsetMs)} disabled={!inside} title={inside ? "Move the recording here" : "Not in the recording"}>
                  <span className="rp-ev__at">{mark.offsetMs >= 0 ? formatClock(mark.offsetMs) : "before"}</span>
                  <span className={`rp-call__status${failed ? " is-failed" : ""}`}>{e.status_code || "—"}</span>
                  <span className="rp-ev__what">
                    <span className="rp-ev__title">{eventTitle(e)}</span>
                    <span className="rp-ev__meta">{[e.url_host, e.duration_ms !== undefined ? `${Math.round(e.duration_ms)} ms` : ""].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
                {detail ? (
                  <button type="button" className="rp-call__more" aria-expanded={open === i} onClick={() => setOpen(open === i ? -1 : i)}>
                    {open === i ? "Hide" : "Details"}
                  </button>
                ) : null}
                {e.trace_id ? (
                  <Link className="rp-ev__trace" href={traceHref(project, e.trace_id)} prefetch={false}>
                    Trace
                  </Link>
                ) : null}
              </div>
              {detail && open === i ? (
                <div className="rp-call__detail">
                  <NetworkPart title="Request" part={detail.request} />
                  <NetworkPart title="Response" part={detail.response} />
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
      {recorded === 0 ? (
        <p className="rp-note rp-note--flat">
          Headers and bodies are recorded only for the URLs the app lists: <code>replay({"{ networkDetailUrls: [\"https://api.example.com\"] }"})</code>.
        </p>
      ) : null}
    </>
  );
}

/** One side of a recorded call: its headers and its body as the browser sent them, secrets already left out. */
function NetworkPart({ title, part }: { title: string; part: ReplayNetworkPart }) {
  const headers = Object.entries(part.headers);
  return (
    <section className="rp-part" aria-label={title}>
      <h3 className="rp-part__title">{title}</h3>
      {headers.length > 0 ? (
        <dl className="rp-part__headers">
          {headers.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {part.body !== undefined ? <pre className="rp-part__body">{part.body}</pre> : <p className="rp-part__none">{part.size ? `Body of ${formatBytes(part.size)} not recorded.` : "No body recorded."}</p>}
      {part.truncated ? <p className="rp-part__none">Cut at {formatBytes(part.body?.length ?? 0)} of {formatBytes(part.size ?? 0)}.</p> : null}
    </section>
  );
}
