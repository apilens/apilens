"use client";

import { type CSSProperties, type KeyboardEvent, type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { moveFocus, visibleWindow } from "@/lib/explore";
import type { TracePerformanceFinding } from "@/lib/identity";
import { spanTitle } from "@/lib/span-title";
import { levelTone } from "@/lib/request-detail";
import { findingBadge, traceDuration } from "@/lib/trace";
import { BAR_ROOM, type GapReason, type TraceTree, type TreeNode, type TreeRow, allOpen, initialOpen, isFailed, placeOf, spanKey, ticks, visibleRows, wayTo, wayToFailures } from "@/lib/trace-tree";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { SpanIcon } from "./span-icon";
import { SpanPanel } from "./span-panel";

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
const NONE: ReadonlySet<string> = new Set();

/**
 * The span tree beside its timeline (Figma 641:807). Only the rows in view are in the page, and the
 * tree is one tab stop: the arrow keys move and open, Enter or Space selects. It is mounted anew
 * for each answer, so its open rows belong to one trace as it was read.
 *
 * Picking a span opens its panel (SpanPanel, as Apitally's) in the timeline's place; the names
 * stay, the picked row highlighted. Another row switches the panel, and the arrow keys walk it;
 * ×, Esc or the same row again closes it and the bars come back.
 */
export function Waterfall({
  tree,
  findings,
  selected,
  onSelect,
  details,
}: {
  tree: TraceTree;
  /** Null until the summary has arrived, which may be after the rows are drawn. */
  findings: readonly TracePerformanceFinding[] | null;
  /** The span of the URL, "" for none. It may not be in the tree. */
  selected: string;
  /** `replace` while the arrow keys walk the open panel, so they leave no history behind. */
  onSelect: (spanId: string, how?: "push" | "replace") => void;
  /** Where the span panel reads a span's details. */
  details: { project: string; traceId: string; start: string };
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => initialOpen(tree, findings ?? [], selected));
  const [logs, setLogs] = useState(true);
  const [failedOnly, setFailedOnly] = useState(false);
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
  /** The span panel shows over the timeline: open for a linked span, and whenever a span is picked. */
  const [panel, setPanel] = useState(() => tree.spans.has(selected));
  const panelSpan = panel ? tree.spans.get(selected) : undefined;
  const panelOpen = panelSpan !== undefined;
  const closePanel = useCallback(() => {
    setPanel(false);
    takeFocus.current = true;
    redraw();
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

  const keep = useMemo(() => new Set(selected ? [selected] : []), [selected]);
  const rows = useMemo(() => visibleRows(tree, { logs, failedOnly, open, keep }), [tree, logs, failedOnly, open, keep]);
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
    if (!tree.spans.has(selected)) return;
    reveal.current = spanKey(selected);
    setFocusKey(spanKey(selected));
    setOpen((o) => union(o, wayTo(tree, [selected])));
    redraw();
  }, [selected, tree]);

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
  const pick = useCallback((r: TreeRow) => {
    if (r.type === "span") {
      // The open row again closes its panel; any other span opens (or switches) it.
      if (panelOpen && r.span.span_id === selected) setPanel(false);
      else {
        setPanel(true);
        onSelect(r.span.span_id);
      }
    } else if (r.type === "gap") toggle(r.key);
  }, [onSelect, toggle, panelOpen, selected]);

  const moveTo = (i: number) => {
    takeFocus.current = true;
    setFocusKey(rows[i].key);
    redraw();
    scrollTo(i, false);
    // With the panel open the arrows walk it: the span moved to is shown.
    const r = rows[i];
    if (panelOpen && r.type === "span") onSelect(r.span.span_id, "replace");
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = rows[focused];
    if (!row || e.metaKey || e.ctrlKey || e.altKey) return;
    const opens = row.type === "gap" || (row.type === "span" && row.parent);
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
  const marks = useMemo(() => ticks(tree.totalMs, scale), [tree, scale]);
  const { start, end } = visibleWindow(scrollTop, size.height, rows.length, ROW_H);
  const drawn = Array.from({ length: end - start }, (_, i) => start + i);
  // The focused row keeps the browser's focus while it is scrolled away.
  if (rows.length > 0 && (focused < start || focused >= end)) drawn.push(focused);
  const hasSpans = tree.spans.size > 0;
  const unfailed = failedOnly && (!tree.failures || rows.length === 0);

  return (
    <>
      <WaterfallTools
        logs={logs}
        onLogs={() => {
          if (!logs && failedOnly) setOpen((o) => union(o, wayToFailures(tree, { logs: true, keep })));
          setLogs((v) => !v);
        }}
        failedOnly={hasSpans ? failedOnly : undefined}
        onFailedOnly={() => {
          if (!failedOnly) setOpen((o) => union(o, wayToFailures(tree, { logs, keep })));
          setFailedOnly((v) => !v);
        }}
        onExpand={hasSpans ? () => setOpen(allOpen(tree)) : undefined}
        onCollapse={hasSpans ? () => setOpen(NONE) : undefined}
      />
      {selected && !tree.spans.has(selected) ? (
        <p className="trw-line" role="status">
          The linked span isn’t among the spans shown.
        </p>
      ) : null}
      {unfailed ? (
        <StateBox
          icon={<Icon name="check" />}
          title="No failed spans"
          text="None of the spans shown failed."
          action={
            <button type="button" className="ah-btn ah-btn--secondary" onClick={() => setFailedOnly(false)}>
              Show all spans
            </button>
          }
        />
      ) : null}
      <div className={`trw-wrap${panelOpen ? " has-panel" : ""}`} hidden={unfailed}>
      <div
        className="trw"
        hidden={unfailed}
        ref={scroller}
        onScroll={() => {
          cancelAnimationFrame(frame.current);
          frame.current = requestAnimationFrame(() => setScrollTop(scroller.current?.scrollTop ?? 0));
        }}
      >
        <div className="trw-in">
          <div className="trw-head">
            <span className="trw-head__name">{hasSpans ? "Span" : "Log"}</span>
            <div className="trw-head__line" ref={timeline}>
              {marks.map((t) => (
                <span key={t.ms} style={{ left: (t.ms / tree.totalMs) * scale }}>
                  {t.label}
                </span>
              ))}
            </div>
          </div>
          <div className="trw-body" style={{ height: rows.length * ROW_H }}>
            <GridLines at={marks.map((t) => (t.ms / tree.totalMs) * scale)} />
            <div role="tree" aria-label={hasSpans ? "Spans" : "Logs"} onKeyDown={onKeyDown}>
              {drawn.map((i) => {
                const r = rows[i];
                return (
                  <Row
                    key={r.key}
                    row={r}
                    index={i}
                    tree={tree}
                    scale={scale}
                    selected={r.type === "span" && r.span.span_id === selected}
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
      {panelSpan ? (
        <div className="trw-panel">
          <SpanPanel key={panelSpan.span.span_id} project={details.project} traceId={details.traceId} start={details.start} span={panelSpan.span} offsetMs={panelSpan.at - tree.startMs} onClose={closePanel} />
        </div>
      ) : null}
      </div>
    </>
  );
}

/** The row above the tree: what it shows, and opening or closing all of it. Without handlers the buttons wait for the spans. */
function WaterfallTools({
  logs,
  onLogs,
  failedOnly,
  onFailedOnly,
  onExpand,
  onCollapse,
  loading = false,
}: {
  logs: boolean;
  onLogs?: () => void;
  /** Undefined leaves the button out: a trace without spans has none that failed. */
  failedOnly?: boolean;
  onFailedOnly?: () => void;
  onExpand?: () => void;
  onCollapse?: () => void;
  loading?: boolean;
}) {
  return (
    <div className="trw-tools" role="group" aria-label="Waterfall">
      {failedOnly === undefined ? null : (
        <button type="button" className="trw-toggle" aria-pressed={failedOnly} disabled={loading} onClick={onFailedOnly}>
          Failed only
        </button>
      )}
      <button type="button" className="trw-toggle" aria-pressed={logs} disabled={loading} onClick={onLogs}>
        Logs
      </button>
      {onExpand || onCollapse || loading ? (
        <div className="trw-tools__end">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={loading} onClick={onExpand}>
            Expand all
          </button>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={loading} onClick={onCollapse}>
            Collapse all
          </button>
        </div>
      ) : null}
    </div>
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

const Row = memo(function Row({
  row: r,
  index,
  tree,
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
  tree: TraceTree;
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
  const place = r.type === "gap" ? null : placeOf(tree, r);
  const left = (place?.left ?? 0) * scale;
  // One sentence for screen readers, which names the row; the pieces on screen are hidden from them.
  let label: string;
  let name: ReactNode;
  let mark: ReactNode = null;
  let tone = "";
  let opens = false;

  if (r.type === "span") {
    const s = r.span;
    const failed = isFailed(s);
    const service = s.service_name !== tree.spans.get(s.parent_span_id)?.span.service_name ? s.service_name : "";
    const width = Math.max(3, (place?.width ?? 0) * scale);
    const takes = traceDuration(s.duration_ms);
    const short = spanTitle(s.name);
    tone = failed ? " is-failed" : "";
    opens = r.parent;
    label = [s.name, s.service_name, `starts at ${traceDuration(r.offsetMs)}`, `takes ${takes}`, failed && "failed", exception && "has an exception", ...(badges ?? [])].filter(Boolean).join(", ");
    name = (
      <>
        <SpanIcon span={s} />
        <span className="trw-text" title={s.name}>
          {short.title}
        </span>
        {failed ? <span className="ah-badge ah-badge--error">Failed</span> : null}
        {exception ? <span className="ah-badge ah-badge--error">Exception</span> : null}
        {badges?.map((b) => (
          <span key={b} className="ah-badge ah-badge--warn">
            {b}
          </span>
        ))}
        {service || short.detail ? (
          <span className="trw-service" title={service || short.detail}>
            {service || short.detail}
          </span>
        ) : null}
      </>
    );
    mark = (
      <>
        <span className="trw-bar" style={{ left, width }} />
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
      <WaterfallTools logs failedOnly={false} loading />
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
