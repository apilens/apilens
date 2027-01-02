"use client";

import Link from "next/link";
import type { MouseEvent, ReactNode } from "react";
import { type DependencyId, type TableOrder, callDuration, count, dependencyKey, dependencyName, shareText, timeSpent } from "@/lib/dependencies";
import type { DependencyLatencyRow, DependencyRow } from "@/lib/identity";
import { Column, TableFrame } from "../traces/trace-table";

/** The columns the Columns menu can hide, in the row's order (dependencies.css). Dependency always shows. */
export const DEPENDENCY_COLUMNS = [
  { id: "operation", label: "Operation" },
  { id: "calls", label: "Calls" },
  { id: "failed", label: "Failed" },
  { id: "per_request", label: "Per request" },
  { id: "average", label: "Average" },
  { id: "slowest", label: "Slowest" },
  { id: "p95", label: "p95 per call" },
  { id: "share", label: "Of request time" },
  { id: "total", label: "Total time" },
] as const;
export type DependencyColumn = (typeof DEPENDENCY_COLUMNS)[number]["id"];
/** Hidden until the Columns menu shows them: p95 is an estimate from stored spans, read only when shown. */
export const DEFAULT_HIDDEN: readonly DependencyColumn[] = ["p95"];
export const isDependencyColumns = (v: unknown): v is DependencyColumn[] => Array.isArray(v) && v.every((c) => DEPENDENCY_COLUMNS.some((d) => d.id === c));

/**
 * What the requests called, by total time (Figma 645:1476). A row's name is a link to the page with
 * that dependency open, and covers the row; a plain click opens it here. `rows` null draws loading
 * ones.
 */
export function DependencyTable({
  rows,
  open,
  href,
  onOpen,
  hidden = [],
  order,
  onOrder,
  latency,
}: {
  rows: readonly DependencyRow[] | null;
  open: DependencyId | null;
  href: (id: DependencyId) => string;
  onOpen: (id: DependencyId) => void;
  /** Columns hidden from the Columns menu. */
  hidden?: readonly DependencyColumn[];
  /** The column the rows are ordered by; a click on another header orders by it. */
  order: TableOrder;
  onOrder: (order: TableOrder) => void;
  /** Per-call latency by dependency key, for p95: "loading", null when it failed, undefined while the column is hidden. */
  latency?: ReadonlyMap<string, DependencyLatencyRow> | "loading" | null;
}) {
  const current = open && dependencyKey(open);
  const sortable = (name: string, by: TableOrder) => <Column name={name} num sorted={order === by} onSort={() => onOrder(by)} />;
  return (
    <TableFrame
      label="Dependencies"
      kind="dependencies"
      columns={10}
      hide={hidden}
      head={
        <>
          <Column name="Dependency" />
          <Column name="Operation" />
          {sortable("Calls", "calls")}
          {sortable("Failed", "failed")}
          {sortable("Per request", "per_request")}
          {sortable("Average", "average")}
          {sortable("Slowest", "slowest")}
          {sortable("p95 per call", "p95")}
          {sortable("Of request time", "share")}
          {sortable("Total time", "total")}
        </>
      }
      rows={
        rows?.map((d) => {
          const id: DependencyId = { kind: d.kind, system: d.system, target: d.target, operation: d.operation };
          const key = dependencyKey(id);
          const link = { href: href(id), onOpen: () => onOpen(id) };
          return (
            <tr key={key} aria-current={key === current ? "true" : undefined}>
              <td>
                <OpenLink {...link} className="trx-link is-mono" title={dependencyName(id)}>
                  {dependencyName(id)}
                </OpenLink>
              </td>
              <td>
                {d.operation ? (
                  // Above the row's link, so that its own tooltip shows when it is cut.
                  <OpenLink {...link} className="trx-text is-mono" title={d.operation} tabIndex={-1}>
                    {d.operation}
                  </OpenLink>
                ) : (
                  <span className="trx-none">–</span>
                )}
              </td>
              <td className="trx-num">{count(d.calls)}</td>
              <FailedCell n={d.errors} calls={d.calls} />
              <td className="trx-num">{d.calls_per_request.toFixed(1)}</td>
              <td className="trx-num">{callDuration(d.avg_ms)}</td>
              <td className="trx-num">{callDuration(d.max_ms)}</td>
              <P95Cell latency={latency} row={latency instanceof Map ? latency.get(key) : undefined} />
              <ShareCell share={d.share_of_request_ms} />
              <td className="trx-num">{timeSpent(d.total_ms)}</td>
            </tr>
          );
        }) ?? null
      }
    />
  );
}

/** Failed calls: a red dot and the count when any failed, a quiet dash otherwise, as Explore colours only what is wrong. */
function FailedCell({ n, calls }: { n: number; calls: number }) {
  if (n <= 0) return <td className="trx-num is-quiet">–</td>;
  return (
    <td className="trx-num is-failed" title={`${n.toLocaleString("en-US")} of ${calls.toLocaleString("en-US")} calls failed`}>
      <span className="dpx-fdot" aria-hidden="true" />
      {n.toLocaleString("en-US")}
    </td>
  );
}

/** The share of request time as a bar and its words; a dash when the requests took no time. */
function ShareCell({ share }: { share: number | null }) {
  if (share === null) return <td className="trx-num is-quiet">–</td>;
  return (
    <td className="trx-num">
      <span className="dpx-share">
        <span className="dpx-share__bar" aria-hidden="true">
          <span className="dpx-share__fill" style={{ width: `${Math.min(100, Math.max(0, share * 100))}%` }} />
        </span>
        {shareText(share)}
      </span>
    </td>
  );
}

/**
 * The estimated 95th percentile of one call, from stored spans: "~" marks it an estimate, and a low
 * reliability is muted, with the samples behind it in the tooltip.
 */
function P95Cell({ latency, row }: { latency: ReadonlyMap<string, DependencyLatencyRow> | "loading" | null | undefined; row: DependencyLatencyRow | undefined }) {
  if (latency === undefined) return <td className="trx-num" />;
  if (latency === "loading")
    return (
      <td className="trx-num" aria-busy="true">
        <span className="trx-bone trx-bone--1" />
      </td>
    );
  if (latency === null)
    return (
      <td className="trx-num is-quiet" title="Couldn’t load the estimates">
        –
      </td>
    );
  if (!row)
    return (
      <td className="trx-num is-quiet" title="No stored call in this time range">
        –
      </td>
    );
  const exact = row.reliability === "exact";
  const spans = `${row.samples.toLocaleString("en-US")} stored ${row.samples === 1 ? "call" : "calls"}`;
  return (
    <td className={`trx-num${row.reliability === "low" ? " is-quiet" : ""}`} title={exact ? `From ${spans}` : `Estimated from ${spans}${row.reliability === "low" ? ", too few to trust" : ""}`}>
      {exact ? "" : "~"}
      {callDuration(row.p95_ms)}
    </td>
  );
}

/** A plain click opens the dependency on this page; one with a modifier key follows the link. */
function OpenLink({ href, onOpen, children, ...rest }: { href: string; onOpen: () => void; className: string; title: string; tabIndex?: number; children: ReactNode }) {
  const onClick = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onOpen();
  };
  return (
    <Link href={href} prefetch={false} onClick={onClick} {...rest}>
      {children}
    </Link>
  );
}
