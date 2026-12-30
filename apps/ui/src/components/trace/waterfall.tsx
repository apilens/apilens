"use client";

import { type CSSProperties, type KeyboardEvent, type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { moveFocus, visibleWindow } from "@/lib/explore";
import type { LightLog, TracePerformanceFinding } from "@/lib/identity";
import { levelTone } from "@/lib/request-detail";
import { findingBadge, traceDuration } from "@/lib/trace";
import { BAR_ROOM, type GapReason, type TraceTree, type TreeNode, type TreeRow, allOpen, initialOpen, isFailed, placeOf, spanKey, ticks, visibleRows, wayTo, wayToFailures } from "@/lib/trace-tree";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { SpanIcon } from "./span-icon";
import type { Found } from "./trace-search";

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
 * `n` tells one request from the next. `key` is the row to focus, "" for the focused one. After
 * `closing` the details that row may be hidden, and then its nearest parent takes the focus.
 */
export interface FocusRequest {
  n: number;
  key: string;
  closing: boolean;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The span tree beside its timeline (Figma 641:807). Only the rows in view are in the page, and the
 * tree is one tab stop: the arrow keys move and open, Enter or Space selects, Escape closes the
 * details. It is mounted anew for each answer, so its open rows belong to one trace as it was read.
 */
export function Waterfall({
  tree,
  findings,
  selected,
  selectedLog,
  byLog,
  found,
  search,
  details,
  focusRequest,
  onSelect,
  onSelectLog,
  onClose,
}: {
  tree: TraceTree;
  /** Null until the summary has arrived, which may be after the rows are drawn. */
  findings: readonly TracePerformanceFinding[] | null;
  /** The span of the URL, "" for none. It may not be in the tree. */
  selected: string;
  /** The log the details show without a span, "" for none. */
  selectedLog: string;
  /** Whether the span was selected through one of its logs in the tree: the focus stays on that log. */
  byLog: boolean;
  /** What the search marks. */
  found: Found;
  /** The search field, for the tools row. */
  search: ReactNode;
  /** Whether the details are open beside the tree. */
  details: boolean;
  /** Each new request brings the browser's focus back to the tree. */
  focusRequest: FocusRequest;
  onSelect: (spanId: string) => void;
  onSelectLog: (log: LightLog) => void;
  onClose: () => void;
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
   * A row to scroll to, and the one to take the browser's focus ("" for the focused row), once they
   * are drawn. Whoever sets one also calls `redraw`: the rest may not change, and what is left here
   * would move the page at some later render.
   */
  const reveal = useRef<string | null>(null);
  const takeFocus = useRef<string | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  const keep = useMemo(() => new Set(selected ? [selected, ...found.ids] : found.ids), [selected, found.ids]);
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
    setOpen((o) => union(o, wayTo(tree, [selected])));
    if (byLog) return;
    reveal.current = spanKey(selected);
    setFocusKey(spanKey(selected));
    redraw();
  }, [selected, byLog, tree]);

  // The matches of a search: their parents open, and stay open when the search ends.
  useEffect(() => {
    if (found.ids.size > 0) setOpen((o) => union(o, wayTo(tree, found.ids)));
  }, [found.ids, tree]);
  useEffect(() => {
    if (!found.current) return;
    reveal.current = spanKey(found.current);
    setFocusKey(spanKey(found.current));
    redraw();
  }, [found]);

  // Closing the details, or opening another span in them, gives the focus back to the tree. The row
  // of a span that opens takes it once the URL has changed and its parents are open.
  const asked = useRef(focusRequest);
  const closed = useRef(false);
  useEffect(() => {
    if (asked.current === focusRequest) return;
    asked.current = focusRequest;
    const { key, closing } = focusRequest;
    closed.current = closing;
    takeFocus.current = closing ? "" : key;
    if (key) setFocusKey(key);
    if (key && closing) reveal.current = key;
    redraw();
  }, [focusRequest]);
  // Failed only may hide the row of the closed span once the URL has changed.
  useEffect(() => {
    const wasClosed = closed.current;
    closed.current = false;
    if (selected || !wasClosed) return;
    if (document.activeElement !== document.body) return;
    takeFocus.current = "";
    redraw();
  }, [selected]);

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
    if (takeFocus.current === "" || (takeFocus.current !== null && takeFocus.current === rows[focused]?.key)) {
      takeFocus.current = null;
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
    if (r.type === "span") onSelect(r.span.span_id);
    else if (r.type === "log") onSelectLog(r.log);
    else toggle(r.key);
  }, [onSelect, onSelectLog, toggle]);

  const moveTo = (i: number) => {
    takeFocus.current = rows[i].key;
    setFocusKey(rows[i].key);
    redraw();
    scrollTo(i, false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = rows[focused];
    if (!row || e.metaKey || e.ctrlKey || e.altKey) return;
    const opens = row.type === "gap" || (row.type === "span" && row.parent);
    const isOpen = row.type !== "log" && row.open;
    if (e.key === "Enter" || e.key === " ") pick(row);
    else if (e.key === "Escape") {
      if (!details) return;
      onClose();
    }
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
  const unfailed = failedOnly && (!tree.failures || rows.length === 0) && found.ids.size === 0;

  return (
    <>
      <WaterfallTools
        search={hasSpans ? search : null}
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
        onCollapse={hasSpans && !details ? () => setOpen(NONE) : undefined}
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
                    selected={r.type === "span" ? r.span.span_id === selected : r.type === "log" && r.log.id === selectedLog}
                    match={r.type === "span" && found.ids.has(r.span.span_id)}
                    current={r.type === "span" && r.span.span_id === found.current}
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
    </>
  );
}

/** The row above the tree: what it shows, and opening or closing all of it. Without handlers the buttons wait for the spans. */
function WaterfallTools({
  search,
  logs,
  onLogs,
  failedOnly,
  onFailedOnly,
  onExpand,
  onCollapse,
  loading = false,
}: {
  search: ReactNode;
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
      {search}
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
          {onCollapse || loading ? (
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={loading} onClick={onCollapse}>
              Collapse all
            </button>
          ) : null}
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
  match,
  current,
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
  /** Whether the search found the span, and whether it stands on it. */
  match: boolean;
  current: boolean;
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
    tone = failed ? " is-failed" : "";
    opens = r.parent;
    label = [s.name, s.service_name, `starts at ${traceDuration(r.offsetMs)}`, `takes ${takes}`, failed && "failed", match && "match", exception && "has an exception", ...(badges ?? [])].filter(Boolean).join(", ");
    name = (
      <>
        <SpanIcon span={s} />
        <span className="trw-text" title={s.name}>
          {s.name}
        </span>
        {failed ? <span className="ah-badge ah-badge--error">Failed</span> : null}
        {exception ? <span className="ah-badge ah-badge--error">Exception</span> : null}
        {badges?.map((b) => (
          <span key={b} className="ah-badge ah-badge--warn">
            {b}
          </span>
        ))}
        {service ? (
          <span className="trw-service" title={service}>
            {service}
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
      className={`trw-row${tone}${selected ? " is-selected" : ""}${match ? " is-match" : ""}${current ? " is-current" : ""}`}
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

/** The search field while there is nothing to search. */
const SearchWaiting = () => (
  <div className="ah-search trs-field">
    <Icon name="explore" />
    <input type="text" role="searchbox" aria-label="Search this trace by name or attribute" placeholder="Search this trace by name or attribute" disabled />
  </div>
);

/** The waterfall while the spans load: its tools wait, and grey rows stand where the rows will. */
export function WaterfallLoading() {
  return (
    <>
      <WaterfallTools search={<SearchWaiting />} logs failedOnly={false} loading />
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
