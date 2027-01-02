"use client";

import { type KeyboardEvent, type MouseEvent, type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { consumerOf, formatBytes, isSampledOut, latencyTone, moveFocus, rowKey, statusClass, visibleWindow } from "@/lib/explore";
import { type ColumnId, type ColumnPrefs, autoHidden, columnDef, densityRowH, gridTemplate, visibleColumns } from "@/lib/explore-columns";
import { formatCount } from "@/lib/consumers";
import { shownPath } from "@/lib/first-data";
import { statusText } from "@/lib/http-status";
import type { RequestRow } from "@/lib/identity";
import { zoneLabel } from "@/lib/time-zone";
import { useTimeZone } from "@/lib/time-zone-context";
import { formatLatency } from "@/lib/traffic";
import { Icon } from "../icons";
import { useAppName } from "./app-names";
import { TimeHover } from "./time-hover";

/** The sticky header row: 35px and its hairline, as Supabase's (time_range_default.png). */
export const HEAD_H = 36;
/** Row heights in px: one line on wide tables at the chosen density (densityRowH: 32 compact, 40
 *  comfortable), two on phones (path, then time · status · latency). */
export const ROW_H_PHONE = 52;
/** Under this width the table reads as a phone's: two-line rows. */
export const PHONE_W = 640;
/** How close to the end (px) the next page starts loading (Supabase's 300px). */
const LOAD_AHEAD_PX = 300;
/** How a click on a row was made: Shift extends the selection, ⌘/Ctrl toggles one row. */
export type RowClick = { shift: boolean; toggle: boolean };

/** Shimmer rows while the first page loads. */
const SKELETON_ROWS = 12;

/**
 * Explore's table (#1052, after Supabase's DataTableInfinite): 30px rows of 12px mono time, status,
 * method, path and latency under a sticky header. Only the rows in view are in the DOM, so
 * thousands scroll smoothly; the next page loads 300px before the end (infinite scroll), with a
 * small "Loading more requests…" note in the footer while it does, and Retry if it failed. 5xx rows carry a faint red wash, 4xx an amber one. Columns come from the viewer's
 * choices, minus the ones that hide themselves (empty on these rows) and the ones narrow tables
 * drop; under 640px rows take two lines. Rows from before Live was switched on (`dimBefore`) are
 * dimmed so new ones stand out. Rows are one tab stop: arrows, Page Up/Down, Home and End move;
 * Enter or a click opens the request.
 */
export function LogTable({
  rows,
  prefs,
  now,
  dimBefore,
  total,
  hasMore,
  loadingMore,
  moreFailed = false,
  onLoadMore,
  onOpen,
  rowHref,
  caption,
  openId = null,
  selected,
  onSelect,
  onExtend,
  cellMenu,
}: {
  /** null draws the shimmer rows of a first load. */
  rows: RequestRow[] | null;
  prefs: ColumnPrefs;
  now: number;
  /** Rows at or before this instant (ms) are dimmed; null dims none. */
  dimBefore: number | null;
  /** How many requests match, from the chart; null when unknown. */
  total: number | null;
  hasMore: boolean;
  loadingMore: boolean;
  /** The last page failed to load: the button offers to try again. */
  moreFailed?: boolean;
  onLoadMore: () => void;
  /** A click (or Enter) on a row; `how` says whether it selects instead of opening. */
  onOpen?: (row: RequestRow, how: RowClick) => void;
  /** A row's own page: a middle-click opens it in a new tab. */
  rowHref?: (row: RequestRow) => string | null;
  caption?: ReactNode;
  /** The id of the request open in the panel: its row is marked and kept in view. */
  openId?: string | null;
  /** The selected rows' keys (#1053 multi-select). */
  selected?: ReadonlySet<string>;
  /** The row's checkbox. */
  onSelect?: (row: RequestRow, on: boolean) => void;
  /** Shift+↑/↓ from row `from` to row `to`. */
  onExtend?: (from: RequestRow, to: RequestRow) => void;
  /** The ⋯ menu of a cell, or null when the column has none. */
  cellMenu?: (row: RequestRow, col: ColumnId) => ReactNode;
}) {
  const tz = useTimeZone();
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [size, setSize] = useState({ h: 0, w: 0 });
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const frame = useRef(0);
  // The key and index of the first row in view, to keep it in place when Live adds rows above.
  const anchor = useRef<{ key: string; index: number } | null>(null);

  const phone = size.w > 0 && size.w < PHONE_W;
  const rowH = phone ? ROW_H_PHONE : densityRowH(prefs.density);
  const count = rows?.length ?? SKELETON_ROWS;
  const keys = rows?.map(rowKey) ?? [];
  const focusIndex = Math.max(0, focusKey === null ? 0 : keys.indexOf(focusKey));
  // A held ↑/↓ repeats faster than React renders: the index a key press moved to counts at once,
  // until the render that shows it.
  const pendingFocus = useRef<number | null>(null);
  useEffect(() => {
    pendingFocus.current = null;
  }, [focusKey]);
  const auto = autoHidden(rows ?? []);
  const cols = visibleColumns(prefs, auto, size.w);
  const template = phone ? "40px minmax(0, 1fr)" : gridTemplate(cols);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setSize({ h: el.clientHeight, w: el.clientWidth });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // New rows on top: move the scroll by as many rows, so what the reader looks at stays put.
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    if (!el || !a || !rows || el.scrollTop <= 0) return;
    const moved = rows.findIndex((r, i) => rowKey(r, i) === a.key);
    if (moved > a.index) {
      el.scrollTop += (moved - a.index) * rowH;
      setScrollTop(el.scrollTop);
    }
  }, [rows, rowH]);

  useEffect(() => {
    if (!rows) return;
    const first = Math.min(rows.length - 1, Math.floor(scrollTop / rowH));
    anchor.current = first >= 0 ? { key: rowKey(rows[first], first), index: first } : null;
  }, [rows, scrollTop, rowH]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // While Shift, ⌘ or Ctrl is held the rows take no text selection (user-select: none), so a
  // modifier click selects rows in Safari rather than text.
  const [mod, setMod] = useState(false);
  useEffect(() => {
    const read = (e: globalThis.KeyboardEvent | globalThis.MouseEvent) => setMod(e.shiftKey || e.metaKey || e.ctrlKey);
    const off = () => setMod(false);
    window.addEventListener("keydown", read);
    window.addEventListener("keyup", read);
    window.addEventListener("mousemove", read, { passive: true });
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keydown", read);
      window.removeEventListener("keyup", read);
      window.removeEventListener("mousemove", read);
      window.removeEventListener("blur", off);
    };
  }, []);

  // The next page, once the end is near (also when the first page does not fill the view).
  useEffect(() => {
    const el = scroller.current;
    if (!el || !rows || !hasMore || loadingMore || moreFailed) return;
    if (el.scrollHeight - (scrollTop + el.clientHeight) < LOAD_AHEAD_PX) onLoadMore();
  }, [scrollTop, rows, hasMore, loadingMore, moreFailed, onLoadMore, size.h]);

  const onScroll = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => setScrollTop(scroller.current?.scrollTop ?? 0));
  }, []);

  const focusRow = (index: number) => {
    const el = scroller.current;
    if (!el || !rows) return;
    // Row `index` spans [index * rowH, +rowH) below the sticky header row.
    const top = index * rowH;
    const head = HEAD_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + rowH > el.scrollTop + el.clientHeight - head) el.scrollTop = top + rowH + head - el.clientHeight;
    setScrollTop(el.scrollTop);
    pendingFocus.current = index;
    setFocusKey(keys[index]);
    requestAnimationFrame(() => el.querySelector<HTMLElement>(`[data-index="${index}"]`)?.focus({ preventScroll: true }));
  };

  // The open request's row stays in view as ↑/↓ walk the panel through the rows.
  const openIndex = openId && rows ? rows.findIndex((r) => r.id === openId) : -1;
  useEffect(() => {
    const el = scroller.current;
    if (!el || openIndex < 0) return;
    const top = openIndex * rowH;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + rowH > el.scrollTop + el.clientHeight - HEAD_H) el.scrollTop = top + rowH + HEAD_H - el.clientHeight;
    setScrollTop(el.scrollTop);
  }, [openIndex, rowH]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !rows) return;
    if ((e.target as HTMLElement).dataset.index === undefined) return;
    const at = pendingFocus.current ?? focusIndex;
    if (e.key === "Enter" && onOpen && rows[at]) {
      e.preventDefault();
      onOpen(rows[at], { shift: false, toggle: false });
      return;
    }
    const key = e.key === "j" ? "ArrowDown" : e.key === "k" ? "ArrowUp" : e.key;
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 0) / rowH) - 1);
    const next = moveFocus(key, at, rows.length, page);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey && onExtend && rows[at] && rows[next]) onExtend(rows[at], rows[next]);
    // With a request open, moving the focus moves the panel with it.
    else if (openId && onOpen && rows[next]?.id) onOpen(rows[next], { shift: false, toggle: false });
    focusRow(next);
  };

  const { start, end } = visibleWindow(scrollTop, size.h > HEAD_H ? size.h - HEAD_H : 0, count, rowH);
  const shown = [];
  for (let i = start; i < end; i++) {
    shown.push(
      rows ? (
        <LogRow
          key={keys[i]}
          row={rows[i]}
          cols={cols}
          phone={phone}
          rowH={rowH}
          template={template}
          index={i}
          now={now}
          dim={dimBefore !== null && Date.parse(rows[i].timestamp) <= dimBefore}
          focusable={i === focusIndex}
          onFocus={setFocusKey}
          onOpen={onOpen}
          href={rowHref?.(rows[i]) ?? null}
          rowId={keys[i]}
          open={Boolean(openId) && rows[i].id === openId}
          checked={selected?.has(keys[i]) ?? false}
          selecting={(selected?.size ?? 0) > 0}
          onSelect={onSelect}
          cellMenu={cellMenu}
        />
      ) : (
        <SkeletonRow key={i} index={i} cols={phone ? (["path"] as ColumnId[]) : cols} template={template} rowH={rowH} />
      ),
    );
  }

  return (
    <div className="exl">
      <div
        className={`exl-grid${rows ? "" : " is-loading"}${mod ? " is-mod" : ""}`}
        role="grid"
        aria-label="Requests"
        aria-rowcount={rows ? count + 1 : -1}
        aria-colcount={(phone ? 1 : cols.length) + 1}
        aria-busy={rows ? undefined : true}
        ref={scroller}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
      >
        <div role="rowgroup" className="exl-head">
          <div className="exl-row exl-row--head" role="row" aria-rowindex={1} style={{ gridTemplateColumns: template }}>
            <div role="columnheader" className="exl-cell exl-cell--dot">
              <span className="ex-sr">Status class</span>
            </div>
            {phone ? (
              <div role="columnheader" className="exl-cell">
                Request
              </div>
            ) : (
              cols.map((id) => (
                <div key={id} role="columnheader" className={`exl-cell exl-cell--${id}`}>
                  {id === "time" ? `Time (${zoneLabel(tz)})` : columnDef(id).label}
                </div>
              ))
            )}
          </div>
        </div>
        <div role="rowgroup" className="exl-body" style={{ height: count * rowH }}>
          {shown}
        </div>
      </div>
      {rows ? (
        <div className="exl-foot">
          <p aria-live="polite">
            Showing {formatCount(rows.length)}
            {total !== null && total >= rows.length ? ` of ${formatCount(total)}` : ""} {total === 1 || (total === null && rows.length === 1) ? "request" : "requests"}
            {caption ? <> · {caption}</> : null}
          </p>
          {/* No Load more button: the next page loads as the end comes near (infinite scroll), with a
              small note while it does (Figma 5.10, Screen — Explore · infinite scroll, 2026-12-27). */}
          {loadingMore ? (
            <span className="exl-more" role="status">
              <span className="ex-tbtn__spin">
                <Icon name="loader" />
              </span>
              Loading more requests…
            </span>
          ) : moreFailed && hasMore ? (
            <button type="button" className="exf-link exl-more" onClick={onLoadMore}>
              Couldn’t load more requests. Retry
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const LogRow = memo(function LogRow({
  row: r,
  cols,
  phone,
  rowH,
  template,
  index,
  now,
  dim,
  focusable,
  onFocus,
  onOpen,
  href,
  rowId,
  open,
  checked,
  selecting,
  onSelect,
  cellMenu,
}: {
  row: RequestRow;
  open: boolean;
  checked: boolean;
  selecting: boolean;
  onSelect?: (row: RequestRow, on: boolean) => void;
  cellMenu?: (row: RequestRow, col: ColumnId) => ReactNode;
  cols: readonly ColumnId[];
  phone: boolean;
  rowH: number;
  template: string;
  index: number;
  now: number;
  dim: boolean;
  focusable: boolean;
  onFocus: (key: string) => void;
  onOpen?: (row: RequestRow, how: RowClick) => void;
  href: string | null;
  rowId: string;
}) {
  const tz = useTimeZone();
  const cls = statusClass(r.status_code);
  const openable = Boolean(onOpen && r.id);
  const aux = (e: MouseEvent) => {
    if (e.button !== 1 || !href || (e.target as HTMLElement).closest("button, a, input, .exa")) return;
    e.preventDefault();
    window.open(href, "_blank", "noopener");
  };
  const click = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest("button, a, input, .exa")) return;
    if (e.shiftKey) window.getSelection()?.removeAllRanges();
    onOpen?.(r, { shift: e.shiftKey, toggle: e.metaKey || e.ctrlKey });
  };
  // Safari (and Firefox) start or extend a native text selection on a Shift- or ⌘-mousedown, which
  // can swallow the click or paint the rows blue: with a modifier the mousedown is cancelled and the
  // row takes focus itself.
  const down = (e: MouseEvent<HTMLDivElement>) => {
    // A middle-click opens the row's page in a new tab (aux), so it must not start autoscroll.
    if (e.button === 1 && href) return void e.preventDefault();
    if (!(e.shiftKey || e.metaKey || e.ctrlKey) || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, a, .exa")) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
  };
  // The hover checkbox selects too: Shift extends the range, ⌘/Ctrl or a plain click toggles the row.
  const checkClick = (e: MouseEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.shiftKey && onOpen) {
      window.getSelection()?.removeAllRanges();
      onOpen(r, { shift: true, toggle: false });
    } else onSelect?.(r, !checked);
  };
  return (
    <div
      className={`exl-row${openable ? " is-openable" : ""}${dim ? " is-old" : ""}${phone ? " is-phone" : ""}${checked ? " is-checked" : ""}${selecting ? " is-selecting" : ""}`}
      role="row"
      aria-rowindex={index + 2}
      aria-selected={open || checked || undefined}
      data-index={index}
      tabIndex={focusable ? 0 : -1}
      onFocus={() => onFocus(rowId)}
      onClick={openable ? click : undefined}
      onMouseDown={openable ? down : undefined}
      onAuxClick={openable ? aux : undefined}
      style={{ transform: `translateY(${index * rowH}px)`, height: rowH, gridTemplateColumns: template }}
    >
      <div role="gridcell" className="exl-cell exl-cell--dot">
        <span className={`exl-dot exl-dot--${cls}`} title={statusText(r.status_code)} />
        {onSelect ? (
          <span className="exl-check">
          <input
            type="checkbox"
            checked={checked}
            aria-label={`Select ${r.method.toUpperCase()} ${r.raw_path || r.path} at ${r.timestamp}`}
            tabIndex={-1}
            onMouseDown={down}
            onClick={checkClick}
            onChange={() => {}}
          />
          </span>
        ) : null}
      </div>
      {phone ? (
        <div role="gridcell" className="exl-cell exl-cell--stack">
          <PathText row={r} />
          <span className="exl-sub">
            <TimeText row={r} now={now} tz={tz} /> · <span className={`ah-badge ah-badge--mono exl-status ah-badge--${cls}`}>{r.status_code}</span> · {formatLatency(r.response_time_ms)}
          </span>
        </div>
      ) : (
        cols.map((id) => <Cell key={id} id={id} row={r} now={now} tz={tz} menu={cellMenu?.(r, id)} />)
      )}
    </div>
  );
});

/** The row's time as Supabase's table writes it (`19 Nov 26 14:58:13`), its card on hover (TimeHover). */
function TimeText({ row: r, tz }: { row: RequestRow; now: number; tz: string }) {
  const at = Date.parse(r.timestamp);
  if (Number.isNaN(at)) return <span className="exl-faint">{r.timestamp || "–"}</span>;
  return <TimeHover at={at} tz={tz} iso={r.timestamp} />;
}

function PathText({ row: r }: { row: RequestRow }) {
  const path = shownPath(r);
  const title = r.path && r.path !== path ? `${path}\nRoute ${r.method.toUpperCase()} ${r.path}` : path;
  return (
    // Clipped from the left, so the last segment stays in view; the whole path is in the title.
    <span className="exl-clip" title={title}>
      <bdi>{path}</bdi>
    </span>
  );
}

function Cell({ id, row: r, now, tz, menu }: { id: ColumnId; row: RequestRow; now: number; tz: string; menu?: ReactNode }) {
  const app = useAppName(r.app_id);
  const cls = statusClass(r.status_code);
  const content = (() => {
    switch (id) {
      case "time":
        return <TimeText row={r} now={now} tz={tz} />;
      case "status":
        return (
          <span className={`ah-badge ah-badge--mono exl-status ah-badge--${cls}`} title={statusText(r.status_code)}>
            {r.status_code}
          </span>
        );
      case "method":
        return r.method.toUpperCase();
      case "path":
        return (
          <>
            <PathText row={r} />
            {isSampledOut(r) ? (
              <span className="ah-badge exl-tag" title="Sampled out: the SDK kept a base record without headers or bodies.">
                Sampled out
              </span>
            ) : null}
          </>
        );
      case "app":
        return app !== null ? <span title={app}>{app}</span> : <span className="exl-faint">–</span>;
      case "release":
      case "commit": {
        // Plain mono text; "Open in GitHub" is in the cell's ⋯ menu.
        const v = (id === "release" ? r.release : r.commit)?.trim() ?? "";
        return v ? <span title={v}>{v}</span> : <span className="exl-faint">–</span>;
      }
      case "env":
        return r.environment ? <span title={r.environment}>{r.environment}</span> : <span className="exl-faint">–</span>;
      case "latency": {
        const tone = latencyTone(r.response_time_ms);
        return (
          <span className={`exl-lat--${tone}`} title={tone === "ok" ? undefined : tone === "slow" ? "Slower than 500 ms" : "Slower than 2 s"}>
            {formatLatency(r.response_time_ms)}
          </span>
        );
      }
      case "consumer": {
        const c = consumerOf(r);
        return c === null ? <span className="exl-faint">–</span> : <span title={c}>{c}</span>;
      }
      case "size":
        return formatBytes(r.response_size);
      case "db_ms":
      case "http_ms": {
        // From the request's dependency summary: absent when it carries none, which is not 0 ms.
        const ms = id === "db_ms" ? r.db_ms : r.http_ms;
        return typeof ms === "number" ? (
          <span title={`${ms} ms in ${id === "db_ms" ? "database" : "outbound HTTP"} calls`}>{formatLatency(ms)}</span>
        ) : (
          <span className="exl-faint" title="This request reported no dependency calls.">
            –
          </span>
        );
      }
    }
  })();
  return (
    <div role="gridcell" className={`exl-cell exl-cell--${id}${menu ? " has-menu" : ""}`}>
      {content}
      {menu}
    </div>
  );
}

function SkeletonRow({ index, cols, template, rowH }: { index: number; cols: readonly ColumnId[]; template: string; rowH: number }) {
  return (
    <div className="exl-row exl-row--skeleton" role="row" aria-rowindex={index + 2} style={{ transform: `translateY(${index * rowH}px)`, height: rowH, gridTemplateColumns: template }}>
      <div role="gridcell" className="exl-cell exl-cell--dot">
        <span className="exl-bone exl-bone--dot" aria-hidden="true" />
      </div>
      {cols.map((id) => (
        <div key={id} role="gridcell" className={`exl-cell exl-cell--${id}`}>
          <span className="exl-bone" aria-hidden="true" />
        </div>
      ))}
    </div>
  );
}
