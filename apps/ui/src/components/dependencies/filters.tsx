"use client";

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type DependenciesQuery, closeDrawer, explorerQuery, shownKinds } from "@/lib/dependencies";
import type { DependencyKindTotal } from "@/lib/identity";
import { type EndpointOption, askRoute, tracesApi } from "@/lib/traces";
import type { EndpointsAnswer } from "@/lib/traces-read";
import { ENDPOINTS_LIMIT } from "@/lib/traffic";
import { FilterBar } from "../explore/filter-bar";
import { FilterIcon } from "../explore/filter-icons";

const ENDPOINT = "endpoint";

/**
 * The filter row, Explore's: the page filters and the shared filter bar on the left, whose one field
 * is the endpoint, and the kinds (Figma 645:1032) on the right. As a click on the row does, a filter
 * set from the keyboard closes the drawer.
 */
export function DependencyFilters({
  project,
  query,
  kinds,
  covered,
  leftCovered,
  href,
  onChange,
  children,
}: {
  project: string;
  query: DependenciesQuery;
  /** What the summary counted; "Other" is offered only when it has calls. */
  kinds: readonly DependencyKindTotal[];
  /** The drawer lies over the kinds, so nothing may reach them. */
  covered: boolean;
  /** On a narrower window it can lie over the rest of the row too. */
  leftCovered: boolean;
  href: (next: DependenciesQuery) => string;
  onChange: (next: DependenciesQuery) => void;
  /** The page filters. */
  children: ReactNode;
}) {
  const q = closeDrawer(query);
  return (
    <div className="exr-tools" role="toolbar" aria-label="Filters">
      <div className="exr-filter" inert={leftCovered}>
        {children}
        <EndpointFilter project={project} query={q} href={href} />
      </div>
      <div className="dpx-kinds" role="group" aria-label="Kind" inert={covered}>
        {[{ kind: "" as const, label: "All" }, ...shownKinds(kinds, q.dep)].map(({ kind, label }) => (
          <button key={kind} type="button" className="dpx-chip" aria-pressed={q.dep === kind} onClick={() => onChange({ ...q, dep: kind })}>
            {label}
          </button>
        ))}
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

/** The shared filter bar over one field: the endpoint, busiest first. */
function EndpointFilter({ project, query: q, href }: { project: string; query: DependenciesQuery; href: (next: DependenciesQuery) => string }) {
  const [open, setOpen] = useState(false);
  const onQuery = useCallback((field: string | null) => setOpen(field === ENDPOINT), []);
  const read = useEndpoints(tracesApi(project, explorerQuery(q), "endpoints"), open);
  const picked = q.path ? nameOf(q) : "";
  const without = href({ ...q, method: "", path: "" });
  return (
    <FilterBar
      label="Filter dependencies"
      placeholder="Add filter…"
      prompt="Filter by Endpoint…"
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
      ]}
      pills={picked ? [{ key: ENDPOINT, label: "Endpoint", op: "=", value: picked, mono: true, without }] : []}
      clear={without}
      // As the page's go(): without Next's mark in the history state, so `useSearchParams` follows.
      navigate={(to) => {
        if (to !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, "", to);
      }}
      onQuery={onQuery}
    />
  );
}
