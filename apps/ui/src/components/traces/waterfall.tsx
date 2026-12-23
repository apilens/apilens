"use client";

import { type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TraceLog } from "@/lib/identity";
import {
  type WaterfallNode,
  type WaterfallRow,
  buildTree,
  durationText,
  flatten,
  intervalsOf,
  matches,
  revealPath,
  spanExceptions,
  ticks,
  timeScale,
} from "@/lib/waterfall";
import type { TraceSpan } from "@/lib/identity";
import { Icon } from "../icons";
import type { SpanFinding } from "../explore/request-panel";
import { SpanDrawer } from "./span-drawer";

type SpanNode = Extract<WaterfallNode, { kind: "span" }>;

/** The waterfall's preferences, kept per browser. */
interface Prefs {
  autogroup: boolean;
  gaps: boolean;
  compress: boolean;
}
const PREFS_KEY = "apilens.trace.waterfall";
const DEFAULT_PREFS: Prefs = { autogroup: true, gaps: true, compress: true };
const PREF_TEXT: { key: keyof Prefs; label: string; note: string }[] = [
  { key: "autogroup", label: "Autogrouping", note: "Fold five or more like sibling spans into one row." },
  { key: "gaps", label: "No instrumentation", note: "Show a row where more than 100 ms passed with no span." },
  { key: "compress", label: "Compressed timeline", note: "Squeeze idle stretches longer than 5% of the trace." },
];

function readPrefs(): Prefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    return raw ? { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<Prefs>) } : DEFAULT_PREFS;
  } catch {
    return DEFAULT_PREFS;
  }
}

/** The list half's share of the grid, clamped so neither half disappears. */
const SPLIT_MIN = 0.1;
const SPLIT_MAX = 0.9;
/** The indent per depth, px. */
const INDENT = 22;

/**
 * The trace's waterfall: a search with a match counter and the
 * preferences, then the span tree on the left and its timeline on the right, split 50/50 and
 * draggable, and the selected span's drawer docked right. Calm by default: every bar is the same
 * neutral; the selected span is the accent and a failed one red.
 */
export function Waterfall({
  project,
  traceId,
  spans,
  logs,
  logsHref,
  findings,
  focusSpanId,
  empty,
}: {
  project: string;
  traceId: string;
  spans: TraceSpan[];
  logs: TraceLog[];
  logsHref: string | null;
  findings: ReadonlyMap<string, SpanFinding[]>;
  focusSpanId: string;
  empty: string;
}) {
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS);
  useEffect(() => setPrefs(readPrefs()), []);
  const setPref = (key: keyof Prefs, on: boolean) =>
    setPrefs((p) => {
      const next = { ...p, [key]: on };
      try {
        window.localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      } catch {
        // Private windows: the choice lasts for this page only.
      }
      return next;
    });

  const tree = useMemo(() => buildTree(spans, { autogroup: prefs.autogroup, gaps: prefs.gaps }), [spans, prefs.autogroup, prefs.gaps]);
  const scale = useMemo(() => timeScale(intervalsOf(tree), tree.duration, prefs.compress), [tree, prefs.compress]);
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => (focusSpanId ? revealPath(tree, focusSpanId, new Set()) : new Set()));
  const rows = useMemo(() => flatten(tree, toggled), [tree, toggled]);
  const [selected, setSelected] = useState(focusSpanId);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  const [split, setSplit] = useState(0.5);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const hits = useMemo(() => (query.trim() ? rows.filter((r) => matches(r.node, query)).map((r) => r.node.id) : []), [rows, query]);
  const current = hits.length ? hits[Math.min(hit, hits.length - 1)] : "";
  useEffect(() => setHit(0), [query]);

  const selectedNode = useMemo(() => {
    const find = (nodes: WaterfallNode[]): SpanNode | null => {
      for (const n of nodes) {
        if (n.kind === "gap") continue;
        if (n.kind === "span" && n.id === selected) return n;
        const f = find(n.kind === "span" ? n.children : n.spans);
        if (f) return f;
      }
      return null;
    };
    return selected ? find(tree.roots) : null;
  }, [tree, selected]);

  // The open span goes in the URL, so the page can be shared as it is.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (selected) url.searchParams.set("span", selected);
    else url.searchParams.delete("span");
    window.history.replaceState(window.history.state, "", url);
  }, [selected]);

  // Scroll the current search match, or the span opened from the URL, into view.
  const scrollTo = useCallback((id: string) => {
    list.current?.querySelector(`[data-row="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" });
  }, []);
  useEffect(() => {
    if (current) scrollTo(current);
  }, [current, scrollTo]);
  useEffect(() => {
    if (focusSpanId) scrollTo(focusSpanId);
  }, [focusSpanId, scrollTo]);

  const toggle = (id: string) =>
    setToggled((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const step = (by: number) => {
    if (!hits.length) return;
    setHit((h) => (h + by + hits.length) % hits.length);
  };

  // ↑ ↓ move between span rows; → ← open and close; Esc closes the drawer.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const spanRows = rows.filter((r) => r.node.kind !== "gap");
    const at = spanRows.findIndex((r) => r.node.id === selected);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = spanRows[Math.max(0, Math.min(spanRows.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next) {
        if (next.node.kind === "span") setSelected(next.node.id);
        scrollTo(next.node.id);
      }
    } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && at >= 0) {
      const r = spanRows[at];
      if (r.expandable && r.expanded === (e.key === "ArrowLeft")) toggle(r.node.id);
    } else if (e.key === "Escape" && selected) {
      setSelected("");
    }
  };

  // Drag the divider between the list and the timeline.
  const drag = (e: PointerEvent<HTMLDivElement>) => {
    const box = list.current?.getBoundingClientRect();
    if (!box) return;
    const move = (ev: globalThis.PointerEvent) => setSplit(Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, (ev.clientX - box.left) / box.width)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    e.preventDefault();
  };

  if (!spans.length) return <p className="wf-empty">{empty}</p>;

  const marks = ticks(tree.duration);
  return (
    <section className="wf" aria-label="Waterfall">
      <div className="wf-toolbar">
        <label className="ah-search wf-search">
          <Icon name="search" />
          <span className="sr-only">Search spans</span>
          <input
            type="search"
            value={query}
            placeholder="Search spans by op, description or attribute, e.g. span.op:db or status:error"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
            }}
          />
          {query.trim() ? (
            <span className="wf-search__count" aria-live="polite">
              {hits.length ? `${Math.min(hit, hits.length - 1) + 1} / ${hits.length}` : "0 / 0"}
            </span>
          ) : null}
          <button type="button" className="wf-iconbtn" aria-label="Previous match" disabled={!hits.length} onClick={() => step(-1)}>
            <span aria-hidden="true">↑</span>
          </button>
          <button type="button" className="wf-iconbtn" aria-label="Next match" disabled={!hits.length} onClick={() => step(1)}>
            <span aria-hidden="true">↓</span>
          </button>
        </label>
        <div className="wf-prefs">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm wf-prefs__btn" aria-label="Waterfall preferences" aria-expanded={prefsOpen} onClick={() => setPrefsOpen((o) => !o)}>
            <Icon name="settings" />
          </button>
          {prefsOpen ? (
            <div className="ah-pop wf-prefs__menu" role="group" aria-label="Waterfall preferences">
              {PREF_TEXT.map((p) => (
                <label key={p.key} className="wf-prefs__item">
                  <input type="checkbox" checked={prefs[p.key]} onChange={(e) => setPref(p.key, e.target.checked)} />
                  <span>
                    <strong>{p.label}</strong>
                    <span>{p.note}</span>
                  </span>
                </label>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className={`wf-grid${selectedNode ? " has-drawer" : ""}`} ref={grid}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: the tree takes arrow keys as a whole; each row is its own button. */}
        <div className="wf-tree" ref={list} onKeyDown={onKey} style={{ ["--wf-split" as string]: `${split * 100}%` }}>
          <div className="wf-head" aria-hidden="true">
            <div className="wf-head__list" />
            <div className="wf-head__time">
              {marks.map((t) => (
                <span key={t} className="wf-tick" style={{ left: `${scale.x(t) * 100}%` }}>
                  {durationText(t)}
                </span>
              ))}
              {scale.breaks.map((b) => (
                <span key={b.from} className="wf-break__label" style={{ left: `${((b.from + b.to) / 2) * 100}%` }}>
                  skipped {durationText(b.skipped)}
                </span>
              ))}
            </div>
          </div>
          <div className="wf-body" role="tree" aria-label="Spans">
            <div className="wf-guides" aria-hidden="true">
              {marks.map((t) => (
                <span key={t} className="wf-guide" style={{ left: `${scale.x(t) * 100}%` }} />
              ))}
              {scale.breaks.map((b) => (
                <span key={b.from} className="wf-break" style={{ left: `${b.from * 100}%`, width: `${(b.to - b.from) * 100}%` }} />
              ))}
            </div>
            {rows.map((r, i) => (
              <Row
                key={r.node.id}
                row={r}
                odd={i % 2 === 1}
                x={scale.x}
                selected={r.node.id === selected}
                hit={hits.includes(r.node.id)}
                current={r.node.id === current}
                finding={r.node.kind === "span" ? findings.get(r.node.id) : undefined}
                onSelect={() => {
                  if (r.node.kind === "span") setSelected(r.node.id === selected ? "" : r.node.id);
                  else if (r.node.kind === "group") toggle(r.node.id);
                }}
                onToggle={() => toggle(r.node.id)}
              />
            ))}
          </div>
          <div className="wf-divider" role="separator" aria-orientation="vertical" aria-label="Resize the span list" onPointerDown={drag} />
        </div>
        {selectedNode ? (
          <SpanDrawer
            project={project}
            traceId={traceId}
            node={selectedNode}
            origin={tree.origin}
            logs={logs}
            logsHref={logsHref}
            findings={findings.get(selectedNode.id) ?? []}
            onClose={() => setSelected("")}
          />
        ) : null}
      </div>
    </section>
  );
}

/** One row: the connector guides, the count pill, `op — description`, then the bar on the timeline. */
function Row({
  row,
  odd,
  x,
  selected,
  hit,
  current,
  finding,
  onSelect,
  onToggle,
}: {
  row: WaterfallRow;
  odd: boolean;
  x: (t: number) => number;
  selected: boolean;
  hit: boolean;
  current: boolean;
  finding: SpanFinding[] | undefined;
  onSelect: () => void;
  onToggle: () => void;
}) {
  const n = row.node;
  const failed = n.kind !== "gap" && n.failed;
  const left = x(n.start);
  const width = Math.max(0, x(n.end) - left);
  // The duration sits after the bar; when the bar reaches the right edge, before it; when it also
  // starts at the left edge, inside it.
  const place = left + width < 0.82 ? "after" : left > 0.18 ? "before" : "inside";
  const label: ReactNode =
    n.kind === "gap" ? (
      <span className="wf-label wf-label--gap">No instrumentation</span>
    ) : (
      <span className="wf-label">
        <span className="wf-label__op">{n.kind === "group" ? "Autogrouped" : n.op}</span>
        <span className="wf-label__dash"> — </span>
        <span className="wf-label__desc">{n.kind === "group" ? `${n.spans.length} × ${n.op} ${n.description}` : n.description}</span>
        {n.kind === "span" && n.span.service_name ? <span className="wf-label__svc">{n.span.service_name}</span> : null}
        {finding?.map((f) => (
          <span key={f.label} className="wf-chip" title={f.text}>
            {f.label}
          </span>
        ))}
      </span>
    );
  const exceptions = n.kind === "span" ? spanExceptions(n.span).length : 0;
  return (
    <div
      className={`wf-row${odd ? " is-odd" : ""}${selected ? " is-selected" : ""}${hit ? " is-hit" : ""}${current ? " is-current" : ""}${failed ? " is-failed" : ""} wf-row--${n.kind}`}
      data-row={n.id}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-expanded={row.expandable ? row.expanded : undefined}
    >
      <div className="wf-cell wf-cell--list">
        <span className="wf-indent" style={{ width: `${row.depth * INDENT + 6}px` }} aria-hidden="true">
          {row.guides.map((g, d) => (g ? <span key={d} className="wf-line" style={{ left: `${d * INDENT + 14}px` }} /> : null))}
          {row.depth > 0 ? <span className={`wf-elbow${row.last ? " is-last" : ""}`} style={{ left: `${(row.depth - 1) * INDENT + 14}px` }} /> : null}
        </span>
        {row.expandable ? (
          <button type="button" className={`wf-count${failed ? " is-failed" : ""}`} aria-label={`${row.expanded ? "Collapse" : "Expand"} ${row.count} spans`} onClick={onToggle}>
            {row.count}
            <span className={`wf-count__chev${row.expanded ? " is-open" : ""}`} aria-hidden="true" />
          </button>
        ) : (
          <span className="wf-count wf-count--none" aria-hidden="true" />
        )}
        {n.kind === "gap" ? (
          label
        ) : (
          <button type="button" className="wf-select" onClick={onSelect} title={n.kind === "span" ? n.description : `${n.spans.length} × ${n.description}`}>
            {failed ? <span className="wf-dot" aria-label="Failed" /> : null}
            {label}
          </button>
        )}
      </div>
      <div className="wf-cell wf-cell--time" aria-hidden="true">
        <span
          className={`wf-bar${n.kind === "gap" ? " wf-bar--gap" : ""}${n.kind === "group" ? " wf-bar--group" : ""}`}
          style={{ left: `${left * 100}%`, width: `max(2px, ${width * 100}%)` }}
        />
        {n.kind !== "gap" && exceptions ? <span className="wf-marker" style={{ left: `${(left + width) * 100}%` }} /> : null}
        <span
          className={`wf-dur is-${place}`}
          style={place === "after" ? { left: `calc(${(left + width) * 100}% + 6px)` } : place === "before" ? { right: `calc(${(1 - left) * 100}% + 6px)` } : { right: `calc(${(1 - left - width) * 100}% + 6px)` }}
        >
          {durationText(n.end - n.start)}
        </span>
      </div>
    </div>
  );
}
