"use client";

import Link from "next/link";
import { type MouseEvent, type ReactNode, useEffect, useRef } from "react";
import { statusClass } from "@/lib/explore";
import type { TraceRow, TraceShape } from "@/lib/identity";
import { zoneLabel } from "@/lib/time-zone";
import { useTimeZone } from "@/lib/time-zone-context";
import { type TraceSort, rowHref, rowStatus, rowTitle } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import { TimeHover } from "../explore/time-hover";
import { Meter, type MeterTone } from "./meter";
import { TraceShapeBar } from "./trace-shape";

/** Rows drawn while a list is read. */
const BONES = 14;

const Arrow = () => (
  <svg className="trx-arrow" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 5v14" />
    <path d="m19 12-7 7-7-7" />
  </svg>
);

/** A column header; the one the rows are ordered by has the arrow, and `onSort` makes it a button. */
export function Column({ name, num = false, sorted, onSort, dot = false, legend }: { name: string; num?: boolean; sorted?: boolean; onSort?: () => void; dot?: boolean; legend?: ReactNode }) {
  if (dot)
    return (
      <th scope="col" className="trx-dotcell">
        <span className="ex-sr">{name}</span>
      </th>
    );
  const text = (
    <>
      {name}
      {sorted ? <Arrow /> : null}
    </>
  );
  return (
    <th scope="col" className={num ? "trx-num" : undefined} aria-sort={sorted ? "descending" : undefined}>
      {legend ? (
        <span className="trx-legend">
          {text}
          {legend}
        </span>
      ) : null}
      {legend ? null : onSort ? (
        <button type="button" className={`trx-sort${sorted ? " is-on" : ""}`} onClick={onSort}>
          {text}
        </button>
      ) : sorted ? (
        <span className="trx-sort is-on">{text}</span>
      ) : (
        text
      )}
    </th>
  );
}

/** Opens a row in the list's drawer on a plain click; a modified or middle click keeps the link’s own way. */
export type RowOpen = (e: MouseEvent<HTMLAnchorElement>) => void;

/** The row's own link; it covers the whole row. */
export function RowLink({ href, children, mono = false, onOpen, title }: { href: string; children: ReactNode; mono?: boolean; onOpen?: RowOpen; /** The tooltip; the text itself when it is a string. */ title?: string }) {
  return (
    <Link className={`trx-link${mono ? " is-mono" : ""}`} href={href} prefetch={false} title={title ?? (typeof children === "string" ? children : undefined)} onClick={onOpen}>
      {children}
    </Link>
  );
}

/** Text of a row that may be cut: above the row's link so that its tooltip shows, going to the same place. */
export function RowText({ href, text, mono = false, onOpen }: { href: string; text: string; mono?: boolean; onOpen?: RowOpen }) {
  if (!text) return <span className="trx-none">–</span>;
  return (
    <Link className={`trx-text${mono ? " is-mono" : ""}`} href={href} prefetch={false} tabIndex={-1} title={text} onClick={onOpen}>
      {text}
    </Link>
  );
}

/** Failed spans: red when any failed, a quiet zero otherwise, as Explore colours only what is wrong. */
export const Failed = ({ n }: { n: number }) => <td className={`trx-num ${n > 0 ? "is-failed" : "is-quiet"}`}>{n > 0 ? n.toLocaleString("en-US") : "–"}</td>;

type TableKind = "traces" | "spans" | "dependencies";

/** The table of the list and of the search: only its rows scroll. `rows` null draws loading ones. */
export function TableFrame({
  label,
  kind,
  columns,
  head,
  rows,
  onEnd,
  hide,
}: {
  label: string;
  /** Its column widths, in traces.css or dependencies.css. */ kind: TableKind;
  columns: number;
  head: ReactNode;
  rows: ReactNode[] | null;
  /** Called when the last rows scroll into view, as Explore loads its next page. */ onEnd?: () => void;
  /** Columns the Columns menu hid, by id (traces.css hides them). */
  hide?: readonly string[];
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const call = useRef(onEnd);
  call.current = onEnd;
  useEffect(() => {
    const el = end.current;
    if (!el || !scroller.current || !rows) return;
    const seen = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && call.current?.(), { root: scroller.current, rootMargin: "0px 0px 320px 0px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, [rows]);
  return (
    <div ref={scroller} className="trx-scroll" tabIndex={-1}>
      <table className={`trx-table trx-table--${kind}`} aria-label={label} aria-busy={rows === null || undefined} data-hide={hide?.length ? hide.join(" ") : undefined}>
        <thead>
          <tr>{head}</tr>
        </thead>
        <tbody>
          {rows ??
            Array.from({ length: BONES }, (_, r) => (
              <tr key={r} aria-hidden="true">
                {Array.from({ length: columns }, (_c, c) => (
                  <td key={c}>
                    <span className={`trx-bone trx-bone--${r % 3}`} />
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
      <div ref={end} aria-hidden="true" />
    </div>
  );
}

/** Explore's level dot: the HTTP class when there is a code, else red when a span failed. */
const dotClass = (r: Pick<TraceRow, "root_status_code" | "errors">): string => {
  const cls = r.root_status_code > 0 ? statusClass(r.root_status_code) : r.errors > 0 ? "5xx" : "2xx";
  return cls === "4xx" || cls === "5xx" ? ` exl-dot--${cls}` : "";
};

/**
 * A service keeps one colour everywhere (by name), from the theme's chart colours: tones of the
 * accent and the neutral only, so a service never reads as a warning or an error.
 */
export const SERVICE_COLOURS = [
  "var(--chart-accent)",
  "var(--chart-neutral)",
  "color-mix(in srgb, var(--chart-accent) 55%, var(--surface-1))",
  "color-mix(in srgb, var(--chart-accent) 45%, var(--chart-neutral))",
] as const;
export function serviceColour(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return SERVICE_COLOURS[h % SERVICE_COLOURS.length];
}

/** Where a trace's time went: database calls, outbound HTTP calls, and the rest (its own code). */
export function timeSplit(r: Pick<TraceRow, "duration_ms" | "db_ms" | "db_calls" | "http_ms" | "http_calls">): { db: number; http: number; code: number } {
  const total = Math.max(r.duration_ms, 0);
  if (total === 0) return { db: 0, http: 0, code: 0 };
  // Calls can overlap (concurrent queries), so their sum may pass the trace's own duration.
  const db = Math.min(r.db_calls ? r.db_ms : 0, total);
  const http = Math.min(r.http_calls ? r.http_ms : 0, total - db);
  return { db: db / total, http: http / total, code: (total - db - http) / total };
}

const pct = (f: number) => `${Math.round(f * 100)}%`;

/** The split's tones: the trace's own code stays quiet, its calls take the chart's two series colours. */
const SPLIT_TONES = { code: "muted", db: "accent", http: "neutral" } as const satisfies Record<"code" | "db" | "http", MeterTone>;

function Breakdown({ row: r }: { row: TraceRow }) {
  const t = timeSplit(r);
  if (r.duration_ms <= 0) return <span className="trx-none">–</span>;
  const tip = [r.db_calls ? `Database ${formatLatency(r.db_ms)} (${r.db_calls} ${r.db_calls === 1 ? "call" : "calls"})` : "", r.http_calls ? `HTTP ${formatLatency(r.http_ms)} (${r.http_calls} ${r.http_calls === 1 ? "call" : "calls"})` : "", `Code ${pct(t.code)}`].filter(Boolean).join(" · ");
  return (
    <Meter
      label={tip}
      parts={[
        { key: "code", value: t.code, tone: SPLIT_TONES.code },
        { key: "db", value: t.db, tone: SPLIT_TONES.db },
        { key: "http", value: t.http, tone: SPLIT_TONES.http },
      ]}
    />
  );
}

function Services({ names }: { names: readonly string[] }) {
  if (!names.length) return <span className="trx-none">–</span>;
  return (
    <span className="trx-svcs" title={names.join(", ")}>
      {names.map((n) => (
        <span key={n} className="trx-svc">
          <span className="trx-svc__dot" style={{ background: serviceColour(n) }} />
          {n}
        </span>
      ))}
    </span>
  );
}

/**
 * The stored traces, latest or slowest first. Built around the trace, not the request: what it was,
 * which services it crossed, where its time went, how many spans and failures, and how long it took
 * next to the slowest on the page.
 */
/** The columns the Columns menu can hide, with their place in the row (traces.css). Time and Trace always show. */
export const TRACE_COLUMNS = [
  { id: "services", label: "Services" },
  { id: "timeline", label: "Timeline" },
  { id: "spans", label: "Spans" },
  { id: "duration", label: "Duration" },
] as const;
/** Hidden until the Columns menu shows them: the timeline's colours already name the services. */
export const DEFAULT_HIDDEN: readonly TraceColumn[] = ["services"];
export type TraceColumn = (typeof TRACE_COLUMNS)[number]["id"];

export function TraceTable({
  project,
  rows,
  sort,
  onSort,
  onEnd,
  openId,
  onOpen,
  hide,
  shapes,
}: {
  project: string;
  rows: readonly TraceRow[] | null;
  sort: TraceSort;
  onSort: (sort: TraceSort) => void;
  onEnd?: () => void;
  /** The trace open in the drawer. */
  openId?: string | null;
  onOpen?: (href: string, e: MouseEvent<HTMLAnchorElement>) => void;
  /** Columns hidden from the Columns menu (TRACE_COLUMNS ids). */
  hide?: readonly TraceColumn[];
  /** Each trace's spans for the Timeline, by id: undefined while read, null when they could not be. */
  shapes?: ReadonlyMap<string, TraceShape | null>;
}) {
  const tz = useTimeZone();
  return (
    <TableFrame
      label="Stored traces"
      kind="traces"
      onEnd={onEnd}
      hide={hide}
      columns={8}
      head={
        <>
          <Column name="Status class" dot />
          <Column name={`Time (${zoneLabel(tz)})`} sorted={sort === "latest"} onSort={() => onSort("latest")} />
          <Column name="ID" />
          <Column name="Trace" />
          <Column name="Services" />
          <Column name="Timeline" />
          <Column name="Spans" num />
          <Column name="Duration" num sorted={sort === "slowest"} onSort={() => onSort("slowest")} />
        </>
      }
      rows={
        rows?.map((r) => {
          const href = rowHref(project, r);
          const status = rowStatus(r);
          const at = Date.parse(r.start);
          // A request names its method and route; a job or loose span has only its name.
          const request = Boolean(r.path) && !(r.kind === "job" && r.job_name);
          return (
            <tr key={r.trace_id} aria-selected={openId ? r.trace_id === openId : undefined}>
              <td className="trx-dotcell">
                <span className={`exl-dot${dotClass(r)}`} />
              </td>
              <td className="trx-time">{Number.isNaN(at) ? <span className="trx-none">–</span> : <TimeHover at={at} tz={tz} iso={r.start} href={href} onOpen={onOpen && ((e) => onOpen(href, e))} />}</td>
              <td className="trx-id" title={r.trace_id}>
                {r.trace_id.slice(0, 8)}
              </td>
              <td>
                {/* Only a request has a status code, so it rides along with the request's name, plain
                    and coloured only when it is a 4xx or 5xx; a job shows just its name. */}
                <span className="trx-trace">
                  <RowLink href={href} mono title={request ? `${r.method.toUpperCase()} ${r.path}` : rowTitle(r)} onOpen={onOpen && ((e) => onOpen(href, e))}>
                    {request ? (
                      <>
                        <span className="trx-method">{r.method.toUpperCase()}</span> {r.path}
                      </>
                    ) : (
                      rowTitle(r)
                    )}
                  </RowLink>
                  {request && r.root_status_code > 0 ? <span className={`trx-code${status.tone === "error" ? " is-error" : status.tone === "warn" ? " is-warn" : ""}`}>{r.root_status_code}</span> : null}
                </span>
              </td>
              <td className="trx-sans">
                <Services names={r.services ?? []} />
              </td>
              <td className="trx-shapecell">{shapes?.get(r.trace_id) === null ? <Breakdown row={r} /> : <TraceShapeBar shape={shapes?.get(r.trace_id)} durationMs={r.duration_ms} />}</td>
              <td className={`trx-num${r.errors > 0 ? " trx-spanfail" : ""}`} title={r.errors > 0 ? `${r.errors} of ${r.spans} spans failed` : undefined}>
                {r.spans.toLocaleString("en-US")}
              </td>
              <td className="trx-num">{formatLatency(r.duration_ms)}</td>
            </tr>
          );
        }) ?? null
      }
    />
  );
}
