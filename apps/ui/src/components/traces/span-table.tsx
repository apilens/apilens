"use client";

import type { MouseEvent } from "react";
import type { SpanSearchRow } from "@/lib/identity";
import { spanDependency, spanRowHref } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import { Column, Failed, RowLink, RowText, TableFrame } from "./trace-table";

/** The traces a span search found, each with its slowest matching span; slowest first. */
export function SpanTable({ project, rows, openId, onOpen }: { project: string; rows: readonly SpanSearchRow[] | null; /** The trace open in the drawer. */ openId?: string | null; onOpen?: (href: string, e: MouseEvent<HTMLAnchorElement>) => void }) {
  return (
    <TableFrame
      label="Traces with a matching span"
      kind="spans"
      columns={8}
      head={
        <>
          <Column name="Matching span" />
          <Column name="Dependency" />
          <Column name="Service" />
          <Column name="Endpoint" />
          <Column name="Matches" num />
          <Column name="Failed" num />
          <Column name="Total time" num />
          <Column name="Slowest" num sorted />
        </>
      }
      rows={
        rows?.map((r) => {
          const href = spanRowHref(project, r);
          const open = onOpen && ((e: MouseEvent<HTMLAnchorElement>) => onOpen(href, e));
          return (
            <tr key={r.trace_id} aria-selected={openId ? r.trace_id === openId : undefined}>
              <td>
                <RowLink href={href} mono onOpen={open}>
                  {r.name || "Unnamed span"}
                </RowLink>
              </td>
              <td>
                <RowText href={href} text={spanDependency(r)} onOpen={open} />
              </td>
              <td>
                <RowText href={href} text={r.service_name} onOpen={open} />
              </td>
              <td>
                <RowText href={href} text={r.path ? `${r.method} ${r.path}`.trim() : ""} mono onOpen={open} />
              </td>
              <td className="trx-num">{r.matches.toLocaleString("en-US")}</td>
              <Failed n={r.errors} />
              <td className="trx-num">{formatLatency(r.total_ms)}</td>
              <td className="trx-num is-strong">{formatLatency(r.duration_ms)}</td>
            </tr>
          );
        }) ?? null
      }
    />
  );
}
