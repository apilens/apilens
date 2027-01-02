"use client";

import Link from "next/link";
import type { MouseEvent, ReactNode } from "react";
import { type DependencyId, callDuration, count, dependencyKey, dependencyName, shareText, timeSpent } from "@/lib/dependencies";
import type { DependencyRow } from "@/lib/identity";
import { Column, Failed, TableFrame } from "../traces/trace-table";

/** The columns the Columns menu can hide, in the row's order (dependencies.css). Dependency always shows. */
export const DEPENDENCY_COLUMNS = [
  { id: "operation", label: "Operation" },
  { id: "calls", label: "Calls" },
  { id: "failed", label: "Failed" },
  { id: "per_request", label: "Per request" },
  { id: "average", label: "Average" },
  { id: "slowest", label: "Slowest" },
  { id: "share", label: "Of request time" },
  { id: "total", label: "Total time" },
] as const;
export type DependencyColumn = (typeof DEPENDENCY_COLUMNS)[number]["id"];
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
}: {
  rows: readonly DependencyRow[] | null;
  open: DependencyId | null;
  href: (id: DependencyId) => string;
  onOpen: (id: DependencyId) => void;
  /** Columns hidden from the Columns menu. */
  hidden?: readonly DependencyColumn[];
}) {
  const current = open && dependencyKey(open);
  return (
    <TableFrame
      label="Dependencies"
      kind="dependencies"
      columns={9}
      hide={hidden}
      head={
        <>
          <Column name="Dependency" />
          <Column name="Operation" />
          <Column name="Calls" num />
          <Column name="Failed" num />
          <Column name="Per request" num />
          <Column name="Average" num />
          <Column name="Slowest" num />
          <Column name="Of request time" num />
          <Column name="Total time" num sorted />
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
              <Failed n={d.errors} />
              <td className="trx-num">{d.calls_per_request.toFixed(1)}</td>
              <td className="trx-num">{callDuration(d.avg_ms)}</td>
              <td className="trx-num">{callDuration(d.max_ms)}</td>
              <td className="trx-num">{shareText(d.share_of_request_ms)}</td>
              <td className="trx-num">{timeSpent(d.total_ms)}</td>
            </tr>
          );
        }) ?? null
      }
    />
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
