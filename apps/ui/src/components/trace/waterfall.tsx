"use client";

import { type CSSProperties, type KeyboardEvent, type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { moveFocus, visibleWindow } from "@/lib/explore";
import type { TraceBrowser, TracePerformanceFinding } from "@/lib/identity";
import { spanTitle } from "@/lib/span-title";
import { type PageLoad, type VitalMark, onPageAxis, pageLoad, vitalBadges, vitalTip } from "@/lib/trace-vitals";
import { levelTone } from "@/lib/request-detail";
import { findingBadge, traceDuration } from "@/lib/trace";
import {
  BAR_ROOM,
  type GapReason,
  MAX_TRAIL,
  type TimeWindow,
  type TraceTree,
  type TreeNode,
  type TreeRow,
  initialOpen,
  isFailed,
  placeIn,
  spanKey,
  visibleRows,
  wayTo,
  windowTicks,
  zoomWindow,
} from "@/lib/trace-tree";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { LogPanel } from "./log-panel";
import { SpanIcon } from "./span-icon";
import { serviceColour } from "../traces/trace-table";
import { type PickedLog, SpanPanel } from "./span-panel";
import "./waterfall-extras.css";
import "./vitals.css";

/** Heights in px that the drawn window depends on; trace.css uses the same numbers. */
const ROW_H = 30;
const HEAD_H = 32;
/** The timeline's width before it is measured. */
const TIMELINE_W = 764;
/** Deeper levels are not indented further, so that their names stay readable. */
const MAX_INDENT = 12;

const GAP_TEXT: Record<GapReason, string> = {
  "start-not-stored": "Start of trace not stored",
  "parent-not-stored": "Parent span not stored",
  "parent-not-shown": "Parent span not shown",
};


const union = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> => ([...b].every((k) => a.has(k)) ? a : new Set([...a, ...b]));

/**
 * The span tree beside its timeline (Figma 641:807). Only the rows in view are in the page, and the
 * tree is one tab stop: the arrow keys move and open, Enter or Space selects. It is mounted anew
 * for each answer, so its open rows belong to one trace as it was read.
 *
 * Picking a span opens its panel (SpanPanel, as Apitally's) in the timeline's place; the names
 * stay, the picked row highlighted. Another row switches the panel, and the arrow keys walk it;
 * ×, Esc or the same row again closes it and the bars come back. A log that stands under no span
 * opens in the same place (LogPanel), and the URL then names no span.
 */
export function Waterfall({
  tree: spanTree,
  findings,
  selected,
  onSelect,
  details,
  browser = null,
}: {
  tree: TraceTree;
  /** Null until the summary has arrived, which may be after the rows are drawn. */
  findings: readonly TracePerformanceFinding[] | null;
  /** The span of the URL, "" for none. It may not be in the tree. */
  selected: string;
  /** "" for no span. `replace` while the arrow keys walk the open panel, so they leave no history behind. */
  onSelect: (spanId: string, how?: "push" | "replace") => void;
  /** Where the span panel reads a span's details. */
  details: { project: string; traceId: string; start: string };
  /** The browser page view behind the trace, from its summary: its load and web vitals become the axis' start and lines. */
  browser?: TraceBrowser | null;
}) {
  const load = useMemo(() => pageLoad(browser, spanTree), [browser, spanTree]);
  const tree = useMemo(() => onPageAxis(spanTree, load), [spanTree, load]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => initialOpen(tree, findings ?? [], selected));
  // The tree shows every span and its logs; failures are marked in place, so there is nothing to toggle.
  const logs = true;
  const failedOnly = false;
  const [focusKey, setFocusKey] = useState(() => spanKey(selected));
  const [scrollTop, setScrollTop] = useState(0);
  const [size, setSize] = useState({ height: 0, timeline: TIMELINE_W });
  const scroller = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  /**
   * A row to scroll to, and whether the focused row should take the browser's focus, once they are
   * drawn. Whoever sets one also calls `redraw`: the rest may not change, and what is left here would
   * move the page at some later render.
   */
  const reveal = useRef<string | null>(null);
  const takeFocus = useRef(false);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  /** The span chosen in the panel, until the link names it. */
  const chosen = useRef<string | null>(null);
  /** The spans the keyboard walked over ("" for a log under none) that the link has yet to name, in order. */
  const walked = useRef<string[]>([]);
  /** The row the keyboard moved to last, by its key. */
  const reached = useRef("");
  /** The span panel shows over the timeline: open for a linked span, and whenever a span is picked. */
  const [panel, setPanel] = useState(() => tree.spans.has(selected));
  /** The open log that stands under no span, by the key of its row: the API can list one id twice. */
  const [loose, setLoose] = useState<string | null>(null);
  const looseLog = useMemo(() => tree.roots.flatMap((n) => (n.type === "log" && n.key === loose ? [n.log] : []))[0], [tree, loose]);
  /** The span shown after such a log, until the link names it: the panel does not close in between. */
  const [next, setNext] = useState<string | null>(null);
  useEffect(() => {
    if (next === selected) setNext(null);
  }, [next, selected]);
  const current = next ?? selected;
  const panelSpan = panel && !looseLog ? tree.spans.get(current) : undefined;
  /** Kept between renders, because the panel renders again only when what it is given changes. */
  const panelLogs = useMemo(() => (panelSpan?.children ?? []).flatMap((c) => (c.type === "log" ? [{ key: c.key, log: c.log }] : [])), [panelSpan]);
  const panelOpen = looseLog !== undefined || panelSpan !== undefined;
  const closePanel = useCallback(() => {
    setPanel(false);
    setLoose(null);
    if (loose !== null) setFocusKey(loose);
    takeFocus.current = true;
    redraw();
  }, [loose]);
  // Back or Forward from such a log: it gives way to what the link then names. The link itself cannot
  // tell, because it is read a moment later, and may name the same span as before the log.
  useEffect(() => {
    if (loose === null && next === null) return;
    const onMove = () => {
      setLoose(null);
      setNext(null);
      setPanel(true);
    };
    window.addEventListener("popstate", onMove);
    return () => window.removeEventListener("popstate", onMove);
  }, [loose, next]);
  // Back or Forward is not the keyboard's walk: the focus goes with it.
  useEffect(() => {
    const onMove = () => {
      walked.current = [];
    };
    window.addEventListener("popstate", onMove);
    return () => window.removeEventListener("popstate", onMove);
  }, []);
  // Esc closes the panel before anything else takes it (the drawer's own Esc reads `defaultPrevented`).
  useEffect(() => {
    if (!panelOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input, textarea, select, [contenteditable='true']")) return;
      if (document.querySelector(".org-pop, .ext-pop, .ah-dialog[open]")) return;
      e.preventDefault();
      e.stopPropagation();
      closePanel();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [panelOpen, closePanel]);


  // Zoom: a window of the timeline, dragged across its time axis; null shows all of it.
  const [win, setWin] = useState<TimeWindow | null>(null);
  const [drag, setDrag] = useState<{ x0: number; x1: number } | null>(null);
  const view = useMemo<TimeWindow>(() => win ?? { from: 0, to: tree.totalMs }, [win, tree]);

  /** The span shown and those above it: a group of repeats that holds one of them stays open. */
  const keep = useMemo(() => {
    const out = new Set<string>();
    for (let n: TreeNode | null | undefined = tree.spans.get(current); n; n = n.parent) if (n.type === "span") out.add(n.span.span_id);
    return out;
  }, [tree, current]);
  const rows = useMemo(() => visibleRows(tree, { logs, failedOnly, open, keep, group: true }), [tree, logs, failedOnly, open, keep]);
  const indexes = useMemo(() => new Map(rows.map((r, i) => [r.key, i])), [rows]);
  const badges = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const f of findings ?? []) {
      const { span, text } = findingBadge(f, (id) => tree.spans.has(id));
      const at = out.get(span) ?? [];
      if (!at.includes(text)) out.set(span, [...at, text]);
    }
    return out;
  }, [findings, tree]);
  /** The spans whose exception is on screen as a log. */
  const told = useMemo(() => new Set(rows.flatMap((r) => (r.type === "log" && r.log.exception ? [r.log.span_id] : []))), [rows]);


  // Findings that arrive after the rows open the way to their spans, and close nothing.
  const early = useRef(findings !== null);
  useEffect(() => {
    if (!findings || early.current) return;
    early.current = true;
    setOpen((o) => union(o, wayTo(tree, findings.map((f) => f.span_id))));
  }, [findings, tree]);

  // The span of the URL: its parents open, and its row comes into view.
  useEffect(() => {
    // The link follows the keys a moment later, when the focus may be further on: it stays there.
    const at = walked.current.lastIndexOf(selected);
    walked.current = at < 0 ? [] : walked.current.slice(at + 1);
    if (walked.current.length || !tree.spans.has(selected)) return;
    reveal.current = at < 0 ? spanKey(selected) : reached.current;
    // Chosen in the panel, whose button is gone: its row takes the focus, now that it can be drawn.
    if (chosen.current === selected) takeFocus.current = true;
    chosen.current = null;
    if (at < 0) setFocusKey(spanKey(selected));
    setOpen((o) => union(o, wayTo(tree, [selected])));
    redraw();
  }, [selected, tree]);

  // A log under no span stays in view. The link lets go of the span a moment after the log opens, and
  // a group that was open only for that span folds then, which moves the rows below it.
  useEffect(() => {
    if (loose === null) return;
    reveal.current = loose;
    redraw();
  }, [loose, selected]);

  useLayoutEffect(() => {
    const box = scroller.current;
    const line = timeline.current;
    if (!box || !line) return;
    const measure = () => setSize({ height: Math.max(0, box.clientHeight - HEAD_H), timeline: line.clientWidth });
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(box);
    seen.observe(line);
    return () => {
      seen.disconnect();
      cancelAnimationFrame(frame.current);
    };
  }, []);

  /** Scrolls row `i` into view: to the middle when `middle` and no part of it shows, else just as far as needed. */
  const scrollTo = useCallback((i: number, middle: boolean) => {
    const box = scroller.current;
    if (!box) return;
    const room = box.clientHeight - HEAD_H;
    const top = i * ROW_H;
    if (top >= box.scrollTop && top + ROW_H <= box.scrollTop + room) return;
    const away = top + ROW_H <= box.scrollTop || top >= box.scrollTop + room;
    box.scrollTop = middle && away ? top - (room - ROW_H) / 2 : top < box.scrollTop ? top : top + ROW_H - room;
    setScrollTop(box.scrollTop);
  }, []);

  useLayoutEffect(() => {
    const i = reveal.current === null ? undefined : indexes.get(reveal.current);
    if (i !== undefined) {
      reveal.current = null;
      scrollTo(i, true);
    }
    if (takeFocus.current) {
      takeFocus.current = false;
      scroller.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus({ preventScroll: true });
    }
  });

  /** The focused row, else the nearest parent of it that is drawn, else the first. */
  const focused = (() => {
    const at = indexes.get(focusKey);
    if (at !== undefined) return at;
    let up: TreeNode | null | undefined = tree.spans.get(focusKey.replace("span:", ""))?.parent;
    while (up && !indexes.has(up.key)) up = up.parent;
    return (up && indexes.get(up.key)) ?? 0;
  })();

  const toggle = useCallback((key: string) => {
    setOpen((o) => {
      const next = new Set(o);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  /** A log picked in the tree: its span's panel opens with that log in full. */
  const [focusLog, setFocusLog] = useState<PickedLog | null>(null);
  /** Opens a log that stands under no span, and takes the span out of the link. */
  const showLoose = useCallback((key: string, how?: "replace") => {
    setLoose(key);
    setNext(null);
    setPanel(false);
    onSelect("", how);
  }, [onSelect]);
  const showSpan = useCallback((id: string, how?: "replace") => {
    if (loose !== null || next !== null) setNext(id);
    setLoose(null);
    setPanel(true);
    onSelect(id, how);
  }, [onSelect, loose, next]);
  const pick = useCallback((r: TreeRow) => {
    walked.current = [];
    if (r.type === "span") {
      setFocusLog(null);
      // The open row again closes its panel; any other span opens (or switches) it.
      if (panelSpan && r.span.span_id === current) setPanel(false);
      else showSpan(r.span.span_id);
    } else if (r.type === "log" && tree.spans.has(r.log.span_id)) {
      const { key } = r;
      setFocusLog((last) => ({ key, n: (last?.n ?? 0) + 1 }));
      showSpan(r.log.span_id);
    } else if (r.type === "log") {
      if (r.key === loose) closePanel();
      else showLoose(r.key);
    } else toggle(r.key);
  }, [toggle, panelSpan, current, tree, loose, closePanel, showLoose, showSpan]);
  /** Shows another span from the panel: its row comes into view and takes the focus. */
  const choose = useCallback((spanId: string) => {
    walked.current = [];
    setFocusLog(null);
    if (spanId === selected && next === null) {
      // The link does not change, so the effect that follows it has nothing to do.
      reveal.current = spanKey(spanId);
      setFocusKey(spanKey(spanId));
      setOpen((o) => union(o, wayTo(tree, [spanId])));
      takeFocus.current = true;
      redraw();
      return;
    }
    chosen.current = spanId;
    showSpan(spanId);
  }, [showSpan, selected, next, tree]);

  const moveTo = (i: number) => {
    takeFocus.current = true;
    reached.current = rows[i].key;
    setFocusKey(rows[i].key);
    redraw();
    scrollTo(i, false);
    // With a panel open the arrows walk it: the span, or the log under no span, moved to is shown.
    const r = rows[i];
    if (!panelOpen) return;
    if (r.type === "span") {
      walked.current.push(r.span.span_id);
      showSpan(r.span.span_id, "replace");
    } else if (r.type === "log" && !tree.spans.has(r.log.span_id)) {
      walked.current.push("");
      showLoose(r.key, "replace");
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = rows[focused];
    if (!row || e.metaKey || e.ctrlKey || e.altKey) return;
    const opens = row.type === "gap" || row.type === "group" || (row.type === "span" && row.parent);
    const isOpen = row.type !== "log" && row.open;
    if (e.key === "Enter" || e.key === " ") pick(row);
    else if (e.key === "ArrowRight") {
      if (opens && !isOpen) toggle(row.key);
      else if (rows[focused + 1]?.depth > row.depth) moveTo(focused + 1);
    } else if (e.key === "ArrowLeft") {
      if (opens && isOpen) toggle(row.key);
      else {
        let up = focused - 1;
        while (up >= 0 && rows[up].depth >= row.depth) up--;
        if (up >= 0) moveTo(up);
      }
    } else {
      const next = moveFocus(e.key, focused, rows.length, Math.max(1, Math.floor(size.height / ROW_H)));
      if (next === null) return;
      moveTo(next);
    }
    e.preventDefault();
  };

  const scale = size.timeline - BAR_ROOM;
  const marks = useMemo(() => windowTicks(view, scale), [view, scale]);
  /** The pointer's x on the time axis, in px from its left edge. */
  const axisX = (clientX: number) => clientX - (timeline.current?.getBoundingClientRect().left ?? 0);
  const { start, end } = visibleWindow(scrollTop, size.height, rows.length, ROW_H);
  const drawn = Array.from({ length: end - start }, (_, i) => start + i);
  // The focused row keeps the browser's focus while it is scrolled away.
  if (rows.length > 0 && (focused < start || focused >= end)) drawn.push(focused);
  const hasSpans = tree.spans.size > 0;

  return (
    <>
      {/* Only while zoomed: the way back to the whole trace. */}
      {win ? (
        <div className="trw-zoombar">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => setWin(null)}>
            Reset zoom
          </button>
        </div>
      ) : null}
      {selected && !tree.spans.has(selected) ? (
        <p className="trw-line" role="status">
          The linked span isn’t among the spans shown.
        </p>
      ) : null}
      <div className={`trw-wrap${panelOpen ? " has-panel" : ""}`}>
      <div
        className="trw"
        ref={scroller}
        onScroll={() => {
          cancelAnimationFrame(frame.current);
          frame.current = requestAnimationFrame(() => setScrollTop(scroller.current?.scrollTop ?? 0));
        }}
      >
        <div className="trw-in">
          <div className={`trw-head${load?.marks.length ? " has-vitals" : ""}`}>
            <span className="trw-head__name">{hasSpans ? "Span" : "Log"}</span>
            <div
              className="trw-head__line trw-zoomable"
              ref={timeline}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                const x = axisX(e.clientX);
                setDrag({ x0: x, x1: x });
                e.currentTarget.setPointerCapture?.(e.pointerId);
              }}
              onPointerMove={(e) => drag && setDrag({ ...drag, x1: axisX(e.clientX) })}
              onPointerUp={(e) => {
                if (!drag) return;
                const next = zoomWindow(view, scale, drag.x0, axisX(e.clientX), tree.totalMs);
                setDrag(null);
                if (next) setWin(next);
              }}
              onPointerCancel={() => setDrag(null)}
            >
              {marks.map((t) => (
                <span key={t.ms} style={{ left: t.x }}>
                  {t.label}
                </span>
              ))}
              {load ? <VitalBadges marks={load.marks} view={view} scale={scale} /> : null}
            </div>
          </div>
          {/* The page load row and the rows share the vitals' lines, which start where their badges end. */}
          <div className="trw-vbox">
          {load ? <VitalLines marks={load.marks} view={view} scale={scale} /> : null}
          {load ? <PageLoadRow load={load} traceEndMs={spanTree.startMs + spanTree.totalMs - load.originMs} view={view} scale={scale} /> : null}
          <div className="trw-body" style={{ height: rows.length * ROW_H }}>
            <GridLines at={marks.map((t) => t.x)} />
            {drag && Math.abs(drag.x1 - drag.x0) >= 6 ? <span className="trw-zoomsel" style={{ left: `calc(var(--names) + ${Math.max(0, Math.min(drag.x0, drag.x1))}px)`, width: Math.abs(drag.x1 - drag.x0) }} aria-hidden="true" /> : null}
            <div role="tree" aria-label={hasSpans ? "Spans" : "Logs"} onKeyDown={onKeyDown}>
              {drawn.map((i) => {
                const r = rows[i];
                return (
                  <Row
                    key={r.key}
                    row={r}
                    index={i}
                    view={view}
                    scale={scale}
                    selected={looseLog ? r.key === loose : r.type === "span" && r.span.span_id === current}
                    focusable={i === focused}
                    badges={r.type === "span" ? badges.get(r.span.span_id) : undefined}
                    exception={r.type === "span" && r.span.has_exception && !told.has(r.span.span_id)}
                    onFocus={setFocusKey}
                    onToggle={toggle}
                    onPick={pick}
                  />
                );
              })}
            </div>
          </div>
          </div>
        </div>
      </div>
      {looseLog ? (
        <div className="trw-panel">
          <LogPanel key={loose} project={details.project} traceId={details.traceId} log={looseLog} traceStartMs={tree.startMs} onClose={closePanel} />
        </div>
      ) : panelSpan ? (
        <div className="trw-panel">
          <SpanPanel
            key={panelSpan.span.span_id}
            project={details.project}
            traceId={details.traceId}
            start={details.start}
            span={panelSpan.span}
            logs={panelLogs}
            focusLog={focusLog}
            traceStartMs={tree.startMs}
            tree={tree}
            onSelect={choose}
            onClose={closePanel}
          />
        </div>
      ) : null}
      </div>
    </>
  );
}


/** Where `ms` (from the axis' origin) sits in px on the timeline in view; null outside it. */
function xOf(ms: number, view: TimeWindow, scale: number): number | null {
  const span = view.to - view.from;
  if (!(span > 0) || ms < view.from || ms > view.to) return null;
  return ((ms - view.from) / span) * scale;
}

/** The page load above the spans: navigation start to the end of the trace, not a span to open. */
function PageLoadRow({ load, traceEndMs, view, scale }: { load: PageLoad; traceEndMs: number; view: TimeWindow; scale: number }) {
  const span = view.to - view.from;
  const from = Math.max(view.from, load.startMs);
  const to = Math.min(view.to, traceEndMs);
  const left = ((from - view.from) / span) * scale;
  const width = to > from ? Math.max(3, ((to - from) / span) * scale) : 0;
  return (
    <div className="trw-pageload" role="note" aria-label={`Page load of ${load.path || "the page"}`}>
      <span className="trw-pageload__name" title={load.path ? `Page load of ${load.path}` : "Page load"}>
        <svg className="trw-pageload__icon" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
          <path d="M2 5.5h12" />
        </svg>
        Page load{load.path ? <span className="trw-pageload__path">{load.path}</span> : null}
      </span>
      <span className="trw-pageload__line">{width ? <span className="trw-pageload__bar" style={{ left, width }} /> : null}</span>
    </div>
  );
}

/** The web vitals as dashed lines across the rows; they never take a click. */
function VitalLines({ marks, view, scale }: { marks: readonly VitalMark[]; view: TimeWindow; scale: number }) {
  return (
    <div className="trw-vitals" aria-hidden="true">
      {marks.map((m) => {
        const x = xOf(m.ms, view, scale);
        return x === null ? null : <span key={m.name} className={`trw-vital is-${m.rating}`} style={{ left: x }} />;
      })}
    </div>
  );
}

/**
 * The vitals' badges, in a lane at the foot of the time axis: each sits on its line (which starts
 * where the badge ends), tinted by its rating; marks close together share one badge. Hovering says
 * what the line means, its value and its rating.
 */
function VitalBadges({ marks, view, scale }: { marks: readonly VitalMark[]; view: TimeWindow; scale: number }) {
  const placed = marks.flatMap((mark) => {
    const x = xOf(mark.ms, view, scale);
    return x === null ? [] : [{ mark, x }];
  });
  return (
    <>
      {vitalBadges(placed).map((b) => (
        <span key={b.marks.map((m) => m.name).join("-")} className="trw-vbadge" style={{ left: b.x }}>
          <Tip label={b.marks.map(vitalTip).join("  ·  ")}>
            <span className={`trw-vbadge__pill is-${b.rating}`} role="img" aria-label={b.marks.map(vitalTip).join("; ")}>
              {b.marks.map((m) => m.name).join(" · ")}
            </span>
          </Tip>
        </span>
      ))}
    </>
  );
}

/** The timeline's vertical lines, behind the rows; `at` in px, or as CSS lengths. */
function GridLines({ at }: { at: readonly (number | string)[] }) {
  return (
    <div className="trw-grid" aria-hidden="true">
      {at.map((left) => (
        <span key={left} style={{ left }} />
      ))}
    </div>
  );
}

const Chevron = ({ open }: { open: boolean }) => (
  <svg className={`trw-chev${open ? " is-open" : ""}`} viewBox="0 0 24 24" aria-hidden="true">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

const indent = (depth: number) => ({ "--d": Math.min(depth, MAX_INDENT) }) as CSSProperties;

/** Where the tree's line under a row at `depth` runs, in px from the name cell's left (under its chevron). */
const lineX = (depth: number) => 27 + depth * 18;

/**
 * The tree's lines left of a row: a line down each level whose branch goes on below this row, and
 * the elbow into the row itself (├ while it has later siblings, └ for the last). Not drawn past the
 * deepest indent.
 */
function Guides({ row }: { row: TreeRow }) {
  const d = row.depth;
  if (d === 0 || d > Math.min(MAX_INDENT, MAX_TRAIL)) return null;
  const last = row.position >= row.siblings;
  const lines: number[] = [];
  for (let j = 1; j < d; j++) if (row.trail[j]) lines.push(lineX(j - 1));
  const x = lineX(d - 1);
  return (
    <>
      {lines.map((left) => (
        <span key={left} className="trw-guide" style={{ left }} />
      ))}
      {last ? null : <span className="trw-guide" style={{ left: x }} />}
      <span className="trw-elbow" style={{ left: x, width: 20 + d * 18 - x - 2 }} />
    </>
  );
}

const Row = memo(function Row({
  row: r,
  index,
  view,
  scale,
  selected,
  focusable,
  badges,
  exception,
  onFocus,
  onToggle,
  onPick,
}: {
  row: TreeRow;
  index: number;
  /** The part of the timeline in view (all of it unless zoomed). */
  view: TimeWindow;
  /** The timeline's width in px. */
  scale: number;
  selected: boolean;
  focusable: boolean;
  /** What the findings say about the span. */
  badges?: readonly string[];
  /** Whether to say that the span has an exception, because no log on screen does. */
  exception: boolean;
  onFocus: (key: string) => void;
  onToggle: (key: string) => void;
  onPick: (row: TreeRow) => void;
}) {
  const place = r.type === "span" ? placeIn(view, scale, r.offsetMs, r.span.duration_ms) : r.type === "log" ? placeIn(view, scale, r.offsetMs, 0) : r.type === "group" ? placeIn(view, scale, r.offsetMs, r.extentMs) : null;
  const left = place?.left ?? 0;
  // One sentence for screen readers, which names the row; the pieces on screen are hidden from them.
  let label: string;
  let name: ReactNode;
  let mark: ReactNode = null;
  let tone = "";
  let opens = false;

  if (r.type === "span") {
    const s = r.span;
    const failed = isFailed(s);
    const width = Math.max(3, place?.width ?? 0);
    const takes = traceDuration(s.duration_ms);
    const short = spanTitle(s.name);
    tone = failed ? " is-failed" : "";
    opens = r.parent;
    label = [s.name, s.service_name, `starts at ${traceDuration(r.offsetMs)}`, `takes ${takes}`, failed && "failed", exception && "has an exception", ...(badges ?? [])].filter(Boolean).join(", ");
    name = (
      <>
        <SpanIcon span={s} />
        <span className="trw-text" title={[s.name, s.service_name, short.detail].filter(Boolean).join(" · ")}>
          {short.title}
        </span>
        {failed ? <span className="ah-badge ah-badge--error">Failed</span> : null}
        {exception ? <span className="ah-badge ah-badge--error">Exception</span> : null}
        {badges?.map((b) => (
          <span key={b} className="ah-badge ah-badge--warn">
            {b}
          </span>
        ))}
        {r.childSpans > 0 ? (
          <span
            className="trw-count"
            title={`${r.childSpans} child ${r.childSpans === 1 ? "span" : "spans"}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(r.key);
            }}
          >
            {r.childSpans}
          </span>
        ) : null}
      </>
    );
    mark = (
      <>
        <span className="trw-bar" style={{ left, width, ...(failed || selected ? {} : { background: serviceColour(s.service_name || "?") }) }} title={`${s.service_name || "Unknown service"} · ${takes}`} />
        <span className="trw-took" style={{ left: left + width + 6 }}>
          {takes}
        </span>
      </>
    );
  } else if (r.type === "log") {
    const l = r.log;
    const level = levelTone(l.level);
    tone = ` is-log is-${level}`;
    label = `Log, ${l.level} ${l.message}, at ${traceDuration(r.offsetMs)}`;
    name = (
      <span className="trw-text" title={l.message}>
        <span className="trw-level">{l.level}</span> {l.message}
      </span>
    );
    mark = <span className="trw-dot" style={{ left }} />;
  } else if (r.type === "group") {
    const first = r.spans[0];
    const short = spanTitle(first.name);
    const width = Math.max(3, place?.width ?? 0);
    opens = true;
    tone = " is-group";
    label = `${r.spans.length} × ${first.name}, ${first.service_name}, ${traceDuration(r.sumMs)} in all`;
    name = (
      <>
        <SpanIcon span={first} />
        <span className="trw-text" title={[first.name, first.service_name].filter(Boolean).join(" · ")}>
          {short.title}
        </span>
        <span className="trw-count is-times">×{r.spans.length}</span>
      </>
    );
    mark = (
      <>
        <span className="trw-bar is-group" style={{ left, width, background: serviceColour(first.service_name || "?") }} title={`${r.spans.length} calls · ${traceDuration(r.sumMs)} in all`} />
        <span className="trw-took" style={{ left: left + width + 6 }}>
          {traceDuration(r.sumMs)}
        </span>
      </>
    );
  } else {
    opens = true;
    tone = " is-gap";
    label = GAP_TEXT[r.reason];
    name = <span className="trw-text">{label}</span>;
  }
  const open = r.type !== "log" && r.open;

  return (
    <div
      role="treeitem"
      className={`trw-row${tone}${selected ? " is-selected" : ""}`}
      aria-level={r.depth + 1}
      aria-posinset={r.position}
      aria-setsize={r.siblings}
      aria-expanded={opens ? open : undefined}
      aria-selected={selected}
      tabIndex={focusable ? 0 : -1}
      style={{ transform: `translateY(${index * ROW_H}px)` }}
      onFocus={() => onFocus(r.key)}
      onClick={() => onPick(r)}
    >
      <span className="ps-sr">{label}</span>
      <div className="trw-name" style={indent(r.depth)} aria-hidden="true">
        <Guides row={r} />
        {r.type === "log" ? null : (
          <span
            className="trw-open"
            onClick={
              opens
                ? (e) => {
                    e.stopPropagation();
                    onToggle(r.key);
                  }
                : undefined
            }
          >
            {opens ? <Chevron open={open} /> : null}
          </span>
        )}
        {name}
      </div>
      <div className="trw-line-cell" aria-hidden="true">
        {mark}
      </div>
    </div>
  );
});

/** Level, name width, and bar start and width in percent, of the rows drawn while the spans load (Figma 647:3337). */
const BONES: readonly (readonly [number, number, number, number])[] = [
  [0, 120, 0, 100], [1, 144, 0, 3], [1, 168, 2, 20], [1, 192, 22, 28], [2, 120, 22, 27], [3, 144, 23, 26], [4, 168, 23, 9], [1, 192, 51, 43],
  [2, 120, 52, 10], [3, 144, 61, 3], [2, 168, 62, 21], [2, 192, 84, 3], [2, 120, 84, 5], [3, 144, 89, 3], [2, 168, 90, 3], [1, 192, 99, 3],
];

/** The waterfall while the spans load: its tools wait, and grey rows stand where the rows will. */
export function WaterfallLoading() {
  return (
    <>
      <div className="trw" aria-busy="true" aria-label="Loading spans" role="group">
        <div className="trw-in">
          <div className="trw-head">
            <span className="trw-head__name">Span</span>
            <div className="trw-head__line" />
          </div>
          <div className="trw-body" style={{ height: BONES.length * ROW_H }} aria-hidden="true">
            <GridLines at={["0%", "19%", "38%", "57%", "75%"]} />
            {BONES.map(([depth, width, left, bar], i) => (
              <div key={i} className="trw-row" style={{ transform: `translateY(${i * ROW_H}px)` }}>
                <div className="trw-name" style={indent(depth)}>
                  <span className="trp-bone" style={{ width }} />
                </div>
                <div className="trw-line-cell">
                  <span className="trp-bone trw-bone" style={{ left: `calc((100% - ${BAR_ROOM}px) * ${left / 100})`, width: `calc((100% - ${BAR_ROOM}px) * ${bar / 100})` }} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}
