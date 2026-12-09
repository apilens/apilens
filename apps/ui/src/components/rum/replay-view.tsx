"use client";

import Link from "next/link";
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import "@rrweb/replay/dist/style.css";
import { formatBytes } from "@/lib/format";
import type { RumReplayDetail, RumReplayEvent } from "@/lib/identity";
import {
  NO_EXTRAS,
  REPLAY_TYPE_HINT,
  REPLAY_TYPE_LABEL,
  type RecorderEvent,
  type ReplayClick,
  type ReplayConsoleLine,
  type ReplayExtras,
  type ReplayNetworkCall,
  type ReplayNetworkPart,
  type ReplayPrivacy,
  type TimelineItem,
  callFailed,
  clampOpening,
  clickTitle,
  currentAt,
  eventTitle,
  formatClock,
  mergeExtras,
  networkDetails,
  pageEvents,
  placeholderRules,
  replayClicks,
  replayClient,
  replayExtras,
  replayMarks,
  replaySegmentsPath,
  replaysHref,
  timelineItems,
} from "@/lib/replays";
import { traceHref } from "@/lib/traces";
import { CallTime } from "../ai/when";
import { CopyValue } from "../copy-value";
import { PageHeader } from "../page-header";
import "./rum.css";

const SPEEDS = [1, 2, 4, 8] as const;
/** How often a live recording is asked for new segments, and how many empty answers end the wait. */
const LIVE_POLL_MS = 5000;
const LIVE_EMPTY_POLLS = 12;

/** What the page uses of the recorder's player (`Replayer` of @rrweb/replay). */
interface Player {
  play(timeOffset?: number): void;
  pause(timeOffset?: number): void;
  getCurrentTime(): number;
  getMetaData(): { startTime: number; endTime: number; totalTime: number };
  setConfig(config: { speed?: number; skipInactive?: boolean }): void;
  addEvent(event: RecorderEvent): void;
  on(event: string, handler: (payload?: unknown) => void): void;
  destroy(): void;
}

type Load = "loading" | "ready" | "empty" | "failed";

const TABS = [
  { slug: "timeline", label: "Timeline" },
  { slug: "clicks", label: "Clicks" },
  { slug: "console", label: "Console" },
  { slug: "network", label: "Network" },
] as const;
type Tab = (typeof TABS)[number]["slug"];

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

/**
 * `/project/<project>/replays/<session>`: one session replay (ADR 0020). The recording plays in a
 * sandboxed frame (nothing in it runs); beside it, the session's page views, API calls and errors
 * and clicks in time order, and what the recording carries of the console and of the calls' headers
 * and bodies (ADR 0022). Choosing a row moves the recording to it. A recording still being made is
 * followed: new segments are appended as they arrive.
 */
export function ReplayView({ project, detail, startMs = 0 }: { project: string; detail: RumReplayDetail; startMs?: number }) {
  const { replay, events } = detail;
  // Where to open the recording (`?t=`), until it is reached or the reader moves the player.
  const opening = useRef(startMs);
  const stage = useRef<HTMLDivElement>(null);
  const player = useRef<Player | null>(null);
  const size = useRef({ width: 0, height: 0 });
  const [load, setLoad] = useState<Load>(replay.playable ? "loading" : "empty");
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [span, setSpan] = useState({ start: Date.parse(replay.started_at), total: replay.duration_ms });
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [skip, setSkip] = useState(true);
  const [live, setLive] = useState(replay.live);
  const [extras, setExtras] = useState<ReplayExtras>(NO_EXTRAS);
  const [tab, setTab] = useState<Tab>("timeline");
  const tabsId = useId();

  // Fit the recorded viewport into the stage, whatever size the page was recorded at.
  const fit = useCallback(() => {
    const el = stage.current;
    const wrapper = el?.querySelector<HTMLElement>(".replayer-wrapper");
    const { width, height } = size.current;
    if (!el || !wrapper || !width || !height) return;
    const scale = Math.min(el.clientWidth / width, el.clientHeight / height);
    wrapper.style.transform = `translate(-50%, -50%) scale(${scale})`;
    wrapper.style.width = `${width}px`;
    wrapper.style.height = `${height}px`;
  }, []);

  useEffect(() => {
    if (!replay.playable) return;
    let gone = false;
    let poll: ReturnType<typeof setTimeout> | undefined;
    let ended = false;

    const sync = () => {
      const p = player.current;
      if (!p) return;
      const meta = p.getMetaData();
      setSpan({ start: meta.startTime, total: meta.totalTime });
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
        setTime(at);
      }
    };
    const append = (list: RecorderEvent[]) => {
      const p = player.current;
      if (!p || list.length === 0) return;
      const at = p.getMetaData().totalTime;
      for (const e of list) p.addEvent(e);
      setExtras((x) => mergeExtras(x, replayExtras(list)));
      sync();
      open();
      // A recording that had played to its end goes on with what just arrived.
      if (ended) {
        ended = false;
        p.play(at);
        setPlaying(true);
      }
    };

    (async () => {
      try {
        const [{ Replayer }, first] = await Promise.all([import("@rrweb/replay"), readSegments(project, replay.session_id, 0)]);
        if (gone || !stage.current) return;
        const found = replayExtras(first.events);
        setExtras(found);
        if (first.events.length < 2) {
          setLoad("empty");
          return;
        }
        const p = new Replayer(first.events as never, { root: stage.current, skipInactive: true, speed: 1, mouseTail: false, showWarning: false, blockClass: "apilens-block", insertStyleRules: placeholderRules(found.privacy) }) as unknown as Player;
        player.current = p;
        p.on("resize", (d) => {
          size.current = d as { width: number; height: number };
          fit();
        });
        p.on("finish", () => {
          ended = true;
          setPlaying(false);
        });
        sync();
        p.pause(0);
        open();
        setLoad("ready");

        let next = first.next;
        let more = first.more;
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
          if (empty >= LIVE_EMPTY_POLLS) setLive(false);
          else poll = setTimeout(tick, LIVE_POLL_MS);
        };
        poll = setTimeout(tick, LIVE_POLL_MS);
      } catch {
        if (!gone) setLoad((l) => (l === "ready" ? l : "failed"));
      }
    })();

    return () => {
      gone = true;
      if (poll) clearTimeout(poll);
      try {
        player.current?.destroy();
      } catch {
        // The stage is already gone.
      }
      player.current = null;
    };
  }, [project, replay.session_id, replay.playable, replay.live, replay.started_at, fit]);

  // The clock follows the player.
  useEffect(() => {
    if (load !== "ready") return;
    const id = setInterval(() => {
      const p = player.current;
      if (p) setTime(Math.min(Math.max(0, p.getCurrentTime()), p.getMetaData().totalTime));
    }, 200);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    const el = stage.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  const seek = (ms: number) => {
    const p = player.current;
    if (!p) return;
    const to = Math.min(Math.max(0, ms), span.total);
    opening.current = 0;
    if (playing) p.play(to);
    else p.pause(to);
    setTime(to);
  };
  const toggle = () => {
    const p = player.current;
    if (!p) return;
    opening.current = 0;
    if (playing) {
      p.pause();
      setPlaying(false);
      return;
    }
    // Played to the end: start again.
    p.play(time >= span.total - 50 ? 0 : time);
    setPlaying(true);
  };
  const changeSpeed = (s: (typeof SPEEDS)[number]) => {
    setSpeed(s);
    player.current?.setConfig({ speed: s });
  };
  const changeSkip = (on: boolean) => {
    setSkip(on);
    player.current?.setConfig({ skipInactive: on });
  };

  const marks = useMemo(() => replayMarks(events, new Date(span.start).toISOString(), new Date(span.start + span.total).toISOString()), [events, span.start, span.total]);
  const clicks = useMemo(() => replayClicks(extras), [extras]);
  const items = useMemo(() => timelineItems(marks, clicks, span.start, span.total), [marks, clicks, span.start, span.total]);
  const clickItems = useMemo(() => items.filter((it) => it.click !== undefined), [items]);
  const current = currentAt(items, time);
  const details = useMemo(() => networkDetails(events, extras.network), [events, extras.network]);
  const calls = useMemo(() => events.flatMap((e, i) => (e.type === "resource" && marks[i] ? [{ event: e, mark: marks[i], detail: details[i] }] : [])), [events, marks, details]);
  const counts: Record<Tab, number> = { timeline: items.length, clicks: clickItems.length, console: extras.console.length, network: calls.length };
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = TABS[(TABS.findIndex((x) => x.slug === tab) + step + TABS.length) % TABS.length].slug;
    setTab(next);
    document.getElementById(`${tabsId}-${next}`)?.focus();
  };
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
        <section className="rp-player" aria-label="Recording">
          <div className="rp-stage" ref={stage}>
            {load === "loading" ? <p className="rp-note">Loading the recording…</p> : null}
            {load === "failed" ? <p className="rp-note">The recording couldn’t be loaded just now. Reload the page to try again.</p> : null}
            {load === "empty" ? <p className="rp-note">This recording can’t be played: its first segment, or one in the middle, never arrived. The session’s events are still listed.</p> : null}
          </div>
          <div className="rp-bar">
            <button type="button" className="rp-btn" onClick={toggle} disabled={!ready} aria-label={playing ? "Pause" : "Play"}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="currentColor">
                {playing ? <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /> : <path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z" />}
              </svg>
            </button>
            <div className="rp-track">
              <input type="range" className="rp-range" min={0} max={Math.max(1, span.total)} step={100} value={Math.min(time, span.total)} disabled={!ready} onChange={(e) => seek(Number(e.target.value))} aria-label="Position in the recording" aria-valuetext={`${formatClock(time)} of ${formatClock(span.total)}`} />
              <div className="rp-marks" aria-hidden="true">
                {span.total > 0
                  ? items
                      .filter((m) => m.inside && m.kind !== "call")
                      .map((m) => <i key={m.key} className={`rp-mark rp-mark--${m.kind}`} style={{ left: `${(m.offsetMs / span.total) * 100}%` }} />)
                  : null}
              </div>
            </div>
            <span className="rp-clock">
              {formatClock(time)} / {formatClock(span.total)}
            </span>
            <label className="rp-opt">
              <span className="st-sr-text">Speed</span>
              <select value={speed} onChange={(e) => changeSpeed(Number(e.target.value) as (typeof SPEEDS)[number])} disabled={!ready}>
                {SPEEDS.map((s) => (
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
          </div>
          {ready ? <PrivacyNote privacy={extras.privacy} /> : null}
        </section>

        <section className="rp-events" aria-label="Session events">
          <h2 className="rp-events__title">
            In this session
            <span className="rp-events__count">
              {replay.views} {replay.views === 1 ? "page view" : "page views"} · {replay.calls} {replay.calls === 1 ? "API call" : "API calls"} · {replay.errors} {replay.errors === 1 ? "error" : "errors"}
            </span>
          </h2>
          <div className="rp-tabs" role="tablist" aria-label="What happened in the session" onKeyDown={onTabKey}>
            {TABS.map((x) => (
              <button key={x.slug} type="button" role="tab" id={`${tabsId}-${x.slug}`} aria-controls={`${tabsId}-panel`} aria-selected={tab === x.slug} tabIndex={tab === x.slug ? 0 : -1} onClick={() => setTab(x.slug)}>
                {x.label}
                <span className="rp-tabs__n">{counts[x.slug]}</span>
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
            {tab === "timeline" ? (
              items.length === 0 ? (
                <p className="rp-note rp-note--flat">The browser sent no page views, calls, errors or clicks for this session.</p>
              ) : (
                <ol className="rp-list">
                  {items.map((it, i) =>
                    it.click !== undefined ? (
                      <ClickRow key={it.key} click={clicks[it.click]} item={it} ready={ready} on={i === current} onSeek={seek} />
                    ) : (
                      <EventRow key={it.key} project={project} event={events[it.event ?? 0]} kind={it.kind as keyof typeof KIND_LABEL} offsetMs={it.offsetMs} inside={it.inside && ready} on={i === current} onSeek={seek} />
                    ),
                  )}
                </ol>
              )
            ) : null}
            {tab === "clicks" ? (
              clickItems.length === 0 ? (
                <p className="rp-note rp-note--flat">{load === "loading" ? "Loading the recording…" : "The person clicked nothing while this was recorded."}</p>
              ) : (
                <ol className="rp-list">
                  {clickItems.map((it, i) => (
                    <ClickRow key={it.key} click={clicks[it.click ?? 0]} item={it} ready={ready} on={i === currentAt(clickItems, time)} onSeek={seek} />
                  ))}
                </ol>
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

const KIND_LABEL = { view: "Page view", call: "API call", failed: "Failed call", error: "Error" } as const;

/** One event of the session: choosing it moves the recording to that moment. */
function EventRow({ project, event: e, kind, offsetMs, inside, on, onSeek }: { project: string; event: RumReplayEvent; kind: keyof typeof KIND_LABEL; offsetMs: number; inside: boolean; on: boolean; onSeek: (ms: number) => void }) {
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (on) row.current?.scrollIntoView({ block: "nearest" });
  }, [on]);
  const meta = e.type === "resource" ? [e.status_code ? String(e.status_code) : "no response", e.duration_ms !== undefined ? `${Math.round(e.duration_ms)} ms` : "", e.url_host ?? ""].filter(Boolean).join(" · ") : e.type === "error" ? (e.handled ? "handled" : "unhandled") : e.view_name !== e.view_path ? e.view_name : "";
  return (
    <li ref={row} className={`rp-ev rp-ev--${kind}${on ? " on" : ""}`}>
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

/** One click of the person: choosing it moves the recording to just before it. */
function ClickRow({ click, item, ready, on, onSeek }: { click: ReplayClick; item: TimelineItem; ready: boolean; on: boolean; onSeek: (ms: number) => void }) {
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (on) row.current?.scrollIntoView({ block: "nearest" });
  }, [on]);
  const inside = item.inside && ready;
  const title = clickTitle(click);
  return (
    <li ref={row} className={`rp-ev rp-ev--click${on ? " on" : ""}`}>
      <button type="button" className="rp-ev__go" onClick={() => onSeek(Math.max(0, item.offsetMs - CLICK_LEAD_MS))} disabled={!inside} title={inside ? "Move the recording here" : "Not in the recording"}>
        <span className="rp-ev__at">{item.offsetMs >= 0 ? formatClock(item.offsetMs) : "before"}</span>
        <i className="rp-mark rp-mark--click" aria-hidden="true" />
        <span className="rp-ev__what">
          <span className="st-sr-text">Click: </span>
          <span className="rp-ev__title">{title}</span>
          <span className="rp-ev__meta">{click.selector && title !== click.selector ? `Click · ${click.selector}` : "Click"}</span>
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
      <strong>This is not what the person saw.</strong> {said.charAt(0).toUpperCase() + said.slice(1)}, the SDK’s privacy default; layout, clicks and scrolling are as they happened. To record the page as shown: <code>replay({`{ ${off} }`})</code>. A canvas is never recorded.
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
