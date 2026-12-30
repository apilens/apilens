"use client";

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type Choice, type TraceFilterField, type TracesQuery, askRoute, consumersApi, tracesApi, viewFields, withFilter } from "@/lib/traces";
import { isTyped, traceOptions, tracePills, withoutFilters } from "@/lib/trace-filter-bar";
import type { EndpointsAnswer } from "@/lib/traces-read";
import { ENDPOINTS_LIMIT } from "@/lib/traffic";
import { FilterBar, type FilterField } from "../explore/filter-bar";
import { FilterIcon } from "../explore/filter-icons";
import { Icon } from "../icons";

const ICONS: Record<TraceFilterField, ReactNode> = {
  endpoint: <FilterIcon name="route" />,
  outcome: <FilterIcon name="triangleAlert" />,
  duration: <Icon name="clock" />,
  kind: <FilterIcon name="hash" />,
  consumer: <FilterIcon name="user" />,
  dep: <FilterIcon name="database" />,
  spanKind: <FilterIcon name="code" />,
  service: <Icon name="box" />,
  spanName: <Icon name="search" />,
};

const HINTS: Partial<Record<TraceFilterField, string>> = {
  endpoint: "Find an endpoint…",
  consumer: "Find a consumer…",
  service: "Service name…",
  spanName: "Part of a span’s name…",
};

/** How long after the last key a consumer search is sent. */
const SEARCH_WAIT_MS = 250;

type Read = { state: "loading" | "failed" } | { state: "ok"; values: readonly Choice[]; capped: boolean };

/**
 * The Traces page's filter bar: the shared one (Traffic's and Explore's), over the fields the view
 * takes (Traces: endpoint, outcome, duration, type, consumer, dependency, span kind; Spans: service
 * and span name instead of type and consumer). Endpoints are read when their field opens; consumers
 * are searched as you type. Every pick is a link the page follows with `navigate`, so the filters
 * stay in the URL.
 */
export function TraceFilterBar({ project, query: q, href, navigate }: { project: string; query: TracesQuery; href: (next: TracesQuery) => string; navigate: (href: string) => void }) {
  const [open, setOpen] = useState<{ field: string | null; text: string }>({ field: null, text: "" });
  const [read, setRead] = useState<{ url: string } & Read>({ url: "", state: "loading" });
  /** Consumer names seen in searches, so a consumer pill shows its name. */
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map());

  const onQuery = useCallback((field: string | null, text: string) => setOpen((o) => (o.field === field && o.text === text ? o : { field, text })), []);
  const search = open.field === "consumer" ? open.text.trim() : "";
  const url = open.field === "endpoint" ? tracesApi(project, q, "endpoints") : open.field === "consumer" ? consumersApi(project, q, search) : "";

  useEffect(() => {
    if (!url) return;
    const stop = new AbortController();
    const timer = window.setTimeout(
      async () => {
        if (url.includes("/endpoints")) {
          const a = await askRoute<EndpointsAnswer>(url, stop.signal);
          if (a === undefined) return;
          setRead(a ? { url, state: "ok", values: a.endpoints.map((e) => ({ value: `${e.method} ${e.path}`, label: `${e.method} ${e.path}` })), capped: a.capped } : { url, state: "failed" });
          return;
        }
        const a = await askRoute<{ ok: true; values: { value: string; label?: string }[] }>(url, stop.signal);
        if (a === undefined) return;
        const values = a ? a.values.map((v) => ({ value: v.value, label: v.label || v.value })) : null;
        setRead(values ? { url, state: "ok", values, capped: false } : { url, state: "failed" });
        if (values) setNames((m) => new Map([...m, ...values.filter((v) => v.label !== v.value).map((v) => [v.value, v.label] as const)]));
      },
      search ? SEARCH_WAIT_MS : 0,
    );
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [url, search]);

  const current = read.url === url ? read : ({ state: "loading" } as Read);
  const fields: FilterField[] = viewFields(q.rows ?? "traces").map(({ field, label }) => {
    const base = { key: field, label, icon: ICONS[field], mono: field === "endpoint", hint: HINTS[field] };
    if (isTyped(field)) return { ...base, typed: { row: (t: string) => (field === "spanName" ? `Contains “${t}”` : t), href: (t: string) => href(withFilter(q, field, t)) } };
    const remote = field === "endpoint" || field === "consumer";
    const values = remote && open.field === field && current.state === "ok" ? current.values : [];
    const note =
      remote && open.field === field
        ? current.state === "loading"
          ? { text: field === "endpoint" ? "Loading endpoints…" : "Loading consumers…" }
          : current.state === "failed"
            ? { text: field === "endpoint" ? "Couldn’t load endpoints." : "Couldn’t load consumers.", error: true }
            : current.state === "ok" && current.capped
              ? { text: `Only the ${ENDPOINTS_LIMIT} busiest endpoints are listed.` }
              : undefined
        : undefined;
    return { ...base, options: traceOptions(field, q, href, values), searched: field === "consumer", note };
  });

  return (
    <FilterBar
      label="Filter traces"
      placeholder="Add filter…"
      prompt={q.rows === "spans" ? "Filter by Endpoint, Outcome, Service, Span name…" : "Filter by Endpoint, Outcome, Duration, Consumer…"}
      rowsName={q.rows === "spans" ? "Spans" : "Traces"}
      fields={fields}
      pills={tracePills(q, href, names)}
      clear={href(withoutFilters(q))}
      navigate={navigate}
      onQuery={onQuery}
    />
  );
}
