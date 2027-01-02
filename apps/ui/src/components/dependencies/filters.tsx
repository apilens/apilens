"use client";

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type DependenciesQuery, KINDS, closeDrawer, explorerQuery } from "@/lib/dependencies";
import type { DependencyRow } from "@/lib/identity";
import { type EndpointOption, askRoute, tracesApi } from "@/lib/traces";
import type { EndpointsAnswer } from "@/lib/traces-read";
import { ENDPOINTS_LIMIT } from "@/lib/traffic";
import { FilterBar, type FilterField, type FilterPill } from "../explore/filter-bar";
import { FilterIcon } from "../explore/filter-icons";

const ENDPOINT = "endpoint";

/**
 * The filter row, Explore's: the sidebar toggle and a hairline, then the page filters and the shared
 * filter bar: Endpoint, Kind, System, Target, Operation and Failed. The drawer can lie over any of it,
 * so it closes once the focus comes here.
 */
export function DependencyFilters({
  project,
  query,
  side,
  onUse,
  href,
  rows,
  children,
}: {
  project: string;
  query: DependenciesQuery;
  /** The sidebar toggle, Explore's, before the filters. */
  side: ReactNode;
  /** The focus came into the row. */
  onUse: () => void;
  href: (next: DependenciesQuery) => string;
  /** The rows the table read, whose values System, Target and Operation list; null while they load. */
  rows: readonly DependencyRow[] | null;
  /** The page filters. */
  children: ReactNode;
}) {
  const q = closeDrawer(query);
  return (
    <div className="exr-tools" role="toolbar" aria-label="Filters" onFocusCapture={onUse}>
      {side}
      <div className="exr-filter">
        {children}
        <DependencyFilterBar project={project} query={q} href={href} rows={rows} />
      </div>
    </div>
  );
}

type Endpoints = { state: "loading" | "failed" } | { state: "ok"; list: readonly EndpointOption[]; /** Less busy ones may be missing. */ capped: boolean };

const nameOf = (e: Pick<EndpointOption, "method" | "path">) => `${e.method} ${e.path}`.trim();

/** The endpoints of the page's time, environment and app, read each time the field opens. */
function useEndpoints(url: string, open: boolean): Endpoints {
  const [read, setRead] = useState<Endpoints>({ state: "loading" });
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    askRoute<EndpointsAnswer>(url, stop.signal).then((a) => {
      if (a !== undefined) setRead(a ? { state: "ok", list: a.endpoints, capped: a.capped } : { state: "failed" });
    });
    // The next opening starts without this one's list.
    return () => {
      stop.abort();
      setRead({ state: "loading" });
    };
  }, [url, open]);
  return read;
}

/** The line under the endpoints: when there are none to list, or not all are listed. */
function endpointsNote(read: Endpoints): { text: string; error?: boolean } | undefined {
  if (read.state !== "ok") return read.state === "loading" ? { text: "Loading endpoints…" } : { text: "Couldn’t load endpoints.", error: true };
  if (read.list.length === 0) return { text: "No endpoints in this time range." };
  return read.capped ? { text: `Only the ${ENDPOINTS_LIMIT} busiest endpoints are listed.` } : undefined;
}

/** A field's values among the rows read, the busiest (by total time) first, each once; "" is left out. */
function valuesOf(rows: readonly DependencyRow[], of: (r: DependencyRow) => string): string[] {
  const time = new Map<string, number>();
  for (const r of rows) if (of(r)) time.set(of(r), (time.get(of(r)) ?? 0) + r.total_ms);
  return [...time.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([v]) => v);
}

/**
 * The shared filter bar. Endpoint reads the endpoints; Kind is the sidebar's; System, Target and
 * Operation list the values of the rows read and narrow those rows here, as Failed does.
 */
function DependencyFilterBar({ project, query: q, href, rows }: { project: string; query: DependenciesQuery; href: (next: DependenciesQuery) => string; rows: readonly DependencyRow[] | null }) {
  const [open, setOpen] = useState(false);
  const onQuery = useCallback((field: string | null) => setOpen(field === ENDPOINT), []);
  const read = useEndpoints(tracesApi(project, explorerQuery(q), "endpoints"), open);
  const picked = q.path ? nameOf(q) : "";
  const listed = rows ?? [];
  const loading = rows === null ? { text: "Loading dependencies…" } : undefined;
  /** A field over the values of the rows, picking one sets `key` of the state. */
  const rowField = (key: "system" | "target" | "operation", label: string, icon: ReactNode, of: (r: DependencyRow) => string): FilterField => {
    const values = valuesOf(listed, of);
    return {
      key,
      label,
      icon,
      mono: true,
      hint: `Find a ${label.toLowerCase()}…`,
      options: values.map((v) => ({ value: v, label: v, on: q[key] === v, href: href({ ...q, [key]: v }) })),
      note: loading ?? (values.length ? undefined : { text: `No ${label.toLowerCase()} among the dependencies here.` }),
    };
  };
  const pill = (key: string, label: string, value: string, without: DependenciesQuery, mono = true): FilterPill => ({ key, label, op: "=", value, mono, without: href(without) });
  const pills: FilterPill[] = [
    ...(picked ? [pill(ENDPOINT, "Endpoint", picked, { ...q, method: "", path: "" })] : []),
    ...(q.dep ? [pill("kind", "Kind", KINDS.find((k) => k.kind === q.dep)?.label ?? q.dep, { ...q, dep: "" }, false)] : []),
    ...(q.system ? [pill("system", "System", q.system, { ...q, system: "" })] : []),
    ...(q.target ? [pill("target", "Target", q.target, { ...q, target: "" })] : []),
    ...(q.operation ? [pill("operation", "Operation", q.operation, { ...q, operation: "" })] : []),
    ...(q.failedOnly ? [pill("failed", "Status", "Failed calls", { ...q, failedOnly: false }, false)] : []),
  ];
  return (
    <FilterBar
      label="Filter dependencies"
      placeholder="Add filter…"
      prompt="Filter by Endpoint, Kind, System, Target, Operation or Status…"
      rowsName="Dependencies"
      fields={[
        {
          key: ENDPOINT,
          label: "Endpoint",
          icon: <FilterIcon name="route" />,
          mono: true,
          hint: "Find an endpoint…",
          options: read.state === "ok" ? read.list.map((e) => ({ value: nameOf(e), label: nameOf(e), on: nameOf(e) === picked, href: href({ ...q, method: e.method, path: e.path }) })) : [],
          note: endpointsNote(read),
        },
        {
          key: "kind",
          label: "Kind",
          icon: <FilterIcon name="database" />,
          options: KINDS.map((k) => ({ value: k.kind, label: k.label, on: q.dep === k.kind, href: href({ ...q, dep: k.kind }) })),
        },
        rowField("system", "System", <FilterIcon name="terminal" />, (r) => r.system),
        rowField("target", "Target", <FilterIcon name="hash" />, (r) => r.target),
        rowField("operation", "Operation", <FilterIcon name="code" />, (r) => r.operation),
        {
          key: "failed",
          label: "Status",
          icon: <FilterIcon name="triangleAlert" />,
          options: [{ value: "failed", label: "Failed calls", on: q.failedOnly, href: href({ ...q, failedOnly: true }) }],
        },
      ]}
      pills={pills}
      clear={href({ ...q, method: "", path: "", dep: "", system: "", target: "", operation: "", failedOnly: false })}
      // As the page's go(): without Next's mark in the history state, so `useSearchParams` follows.
      navigate={(to) => {
        if (to !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, "", to);
      }}
      onQuery={onQuery}
    />
  );
}
