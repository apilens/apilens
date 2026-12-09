"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "@rrweb/replay/dist/style.css";
import { formatBytes } from "@/lib/format";
import type { RumReplayDetail, RumReplayEvent } from "@/lib/identity";
import { REPLAY_TYPE_HINT, REPLAY_TYPE_LABEL, type RecorderEvent, currentMark, eventTitle, formatClock, pageEvents, replayClient, replayMarks, replaySegmentsPath, replaysHref } from "@/lib/replays";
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
 * in time order. Choosing one moves the recording to it. A recording still being made is followed:
 * new segments are appended as they arrive.
 */
export function ReplayView({ project, detail }: { project: string; detail: RumReplayDetail }) {
  const { replay, events } = detail;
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
    const append = (list: RecorderEvent[]) => {
      const p = player.current;
      if (!p || list.length === 0) return;
      const at = p.getMetaData().totalTime;
      for (const e of list) p.addEvent(e);
      sync();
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
        if (first.events.length < 2) {
          setLoad("empty");
          return;
        }
        const p = new Replayer(first.events as never, { root: stage.current, skipInactive: true, speed: 1, mouseTail: false, showWarning: false }) as unknown as Player;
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
        if (!replay.live) return;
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
  }, [project, replay.session_id, replay.playable, replay.live, fit]);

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
    if (playing) p.play(to);
    else p.pause(to);
    setTime(to);
  };
  const toggle = () => {
    const p = player.current;
    if (!p) return;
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
  const current = currentMark(marks, time);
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
                  ? marks
                      .filter((m) => m.inside && m.kind !== "call")
                      .map((m) => <i key={m.index} className={`rp-mark rp-mark--${m.kind}`} style={{ left: `${(m.offsetMs / span.total) * 100}%` }} />)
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
        </section>

        <section className="rp-events" aria-label="Session events">
          <h2 className="rp-events__title">
            In this session
            <span className="rp-events__count">
              {replay.views} {replay.views === 1 ? "page view" : "page views"} · {replay.calls} {replay.calls === 1 ? "API call" : "API calls"} · {replay.errors} {replay.errors === 1 ? "error" : "errors"}
            </span>
          </h2>
          {events.length === 0 ? (
            <p className="rp-note rp-note--flat">The browser sent no page views, calls or errors for this session.</p>
          ) : (
            <ol className="rp-list">
              {events.map((e, i) => {
                const m = marks[i];
                if (!m) return null;
                return <EventRow key={`${e.timestamp}-${i}`} project={project} event={e} kind={m.kind} offsetMs={m.offsetMs} inside={m.inside && ready} on={i === current} onSeek={seek} />;
              })}
            </ol>
          )}
          {detail.events_capped ? <p className="rp-note rp-note--flat">Only the session’s first events are listed.</p> : null}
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
