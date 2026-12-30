"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useRef } from "react";
import { statusClass } from "@/lib/explore";
import type { TraceRow } from "@/lib/identity";
import { zoneLabel } from "@/lib/time-zone";
import { useTimeZone } from "@/lib/time-zone-context";
import { type TraceSort, rowHref, rowStatus, rowTitle } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import { TimeHover } from "../explore/time-hover";

/** Rows drawn while a list is read. */
const BONES = 14;

const Arrow = () => (
  <svg className="trx-arrow" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 5v14" />
    <path d="m19 12-7 7-7-7" />
  </svg>
);

/** A column header; the one the rows are ordered by has the arrow, and `onSort` makes it a button. */
export function Column({ name, num = false, sorted, onSort, dot = false }: { name: string; num?: boolean; sorted?: boolean; onSort?: () => void; dot?: boolean }) {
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
      {onSort ? (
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

/** The row's own link; it covers the whole row. */
export function RowLink({ href, children, mono = false }: { href: string; children: string; mono?: boolean }) {
  return (
    <Link className={`trx-link${mono ? " is-mono" : ""}`} href={href} prefetch={false} title={children}>
      {children}
    </Link>
  );
}

/** Text of a row that may be cut: above the row's link so that its tooltip shows, going to the same place. */
export function RowText({ href, text, mono = false }: { href: string; text: string; mono?: boolean }) {
  if (!text) return <span className="trx-none">–</span>;
  return (
    <Link className={`trx-text${mono ? " is-mono" : ""}`} href={href} prefetch={false} tabIndex={-1} title={text}>
      {text}
    </Link>
  );
}

/** Failed spans: red when any failed, a quiet zero otherwise, as Explore colours only what is wrong. */
export const Failed = ({ n }: { n: number }) => <td className={`trx-num ${n > 0 ? "is-failed" : "is-quiet"}`}>{n > 0 ? n.toLocaleString("en-US") : "–"}</td>;

/** The table of the list and of the search: only its rows scroll. `rows` null draws loading ones. */
export function TableFrame({ label, kind, columns, head, rows, onEnd }: { label: string; /** Its column widths in traces.css. */ kind: "traces" | "spans"; columns: number; head: ReactNode; rows: ReactNode[] | null; /** Called when the last rows scroll into view, as Explore loads its next page. */ onEnd?: () => void }) {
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
      <table className={`trx-table trx-table--${kind}`} aria-label={label} aria-busy={rows === null || undefined}>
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

/** The stored traces, latest or slowest first; laid out as Explore's request table. */
export function TraceTable({ project, rows, sort, onSort, onEnd }: { project: string; rows: readonly TraceRow[] | null; sort: TraceSort; onSort: (sort: TraceSort) => void; onEnd?: () => void }) {
  const tz = useTimeZone();
  return (
    <TableFrame
      label="Stored traces"
      kind="traces"
      onEnd={onEnd}
      columns={11}
      head={
        <>
          <Column name="Status class" dot />
          <Column name={`Time (${zoneLabel(tz)})`} sorted={sort === "latest"} onSort={() => onSort("latest")} />
          <Column name="Status" />
          <Column name="Method" />
          <Column name="Endpoint" />
          <Column name="Services" />
          <Column name="Database" num />
          <Column name="HTTP" num />
          <Column name="Spans" num />
          <Column name="Failed" num />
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
            <tr key={r.trace_id}>
              <td className="trx-dotcell">
                <span className={`exl-dot${dotClass(r)}`} />
              </td>
              <td className="trx-time">{Number.isNaN(at) ? <span className="trx-none">–</span> : <TimeHover at={at} tz={tz} iso={r.start} />}</td>
              <td>
                {status.tone === "none" ? (
                  <span className="trx-none">{status.text}</span>
                ) : (
                  <span className={`ah-badge ah-badge--mono exl-status${status.tone === "neutral" ? "" : ` ah-badge--${status.tone === "error" ? "5xx" : "4xx"}`}`}>{status.text}</span>
                )}
              </td>
              <td>{request ? r.method.toUpperCase() : <span className="trx-none">–</span>}</td>
              <td>
                <RowLink href={href} mono>
                  {request ? r.path : rowTitle(r)}
                </RowLink>
              </td>
              <td className="trx-sans">
                <RowText href={href} text={(r.services ?? []).join(", ")} />
              </td>
              <td className="trx-num">{r.db_calls ? formatLatency(r.db_ms) : <span className="trx-none">–</span>}</td>
              <td className="trx-num">{r.http_calls ? formatLatency(r.http_ms) : <span className="trx-none">–</span>}</td>
              <td className="trx-num">{r.spans.toLocaleString("en-US")}</td>
              <Failed n={r.errors} />
              <td className="trx-num">{formatLatency(r.duration_ms)}</td>
            </tr>
          );
        }) ?? null
      }
    />
  );
}
