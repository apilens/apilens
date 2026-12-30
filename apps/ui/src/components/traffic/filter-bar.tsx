"use client";

import type { ReactNode } from "react";
import type { ExploreRange } from "@/lib/explore-query";
import type { NamedApp } from "@/lib/identity";
import { type TrafficState, appName, trafficHref } from "@/lib/traffic";
import { METRIC_FIELDS, type MetricField, OP_SYMBOL, metricLabel, metricValueText } from "@/lib/traffic-metrics";
import { codeOn, levelState, statusText, toggleCode, toggleLevel } from "@/lib/traffic-status";
import { FilterBar, type FilterField, type FilterPill } from "../explore/filter-bar";
import { FieldIcon, FilterIcon } from "../explore/filter-icons";
import { rangeIsSet } from "../explore/time-range";
import { TrafficTimePill } from "./time-range";

/**
 * The fields Traffic can filter by. The scope fields narrow every number (consumer from the raw
 * requests); the metric fields are conditions on the endpoints table's rows (`p95 > 500 ms`).
 */
type ScopeField = "env" | "app" | "method" | "path" | "consumer" | "status";
const FIELDS: { key: ScopeField; label: string; mono?: boolean }[] = [
  { key: "env", label: "Environment" },
  { key: "app", label: "App" },
  { key: "method", label: "Method", mono: true },
  { key: "path", label: "Endpoint", mono: true },
  { key: "consumer", label: "Consumer" },
  { key: "status", label: "Status", mono: true },
];

type Option = { value: string; label: string; count?: number };

/** A status option's icon: a level's dot (2xx-3xx success, 4xx warning, 5xx error), else Status's. */
function statusIcon(v: string): ReactNode {
  const lvl = v.includes("xx") ? (v.startsWith("5") ? "error" : v.startsWith("4") ? "warning" : "success") : v.startsWith("5") ? "error" : v.startsWith("4") ? "warning" : "success";
  return <span className={`exp-dot exp-dot--${lvl}`} aria-hidden="true" />;
}

/**
 * Traffic's filter bar (the shared FilterBar) over the fields every Traffic number can be narrowed
 * by and the endpoints table's metric conditions (4xx, 5xx, p95, p50: `p95 > 500 ms`).
 */
export function TrafficFilterBar({
  project,
  query: q,
  environments,
  apps,
  methods,
  paths,
  consumers = [],
  statuses = [],
}: {
  project: string;
  query: TrafficState;
  environments: readonly string[];
  apps: NamedApp[] | null;
  /** Methods and endpoint paths to suggest, with request counts where known. */
  methods: Option[];
  paths: Option[];
  /** Consumers to suggest (id, name, requests). */
  consumers?: Option[];
  /** Status levels and codes to suggest. */
  statuses?: Option[];
}) {
  const current: Record<ScopeField, string> = { env: q.env, app: q.app, method: q.method ?? "", path: q.path ?? "", consumer: q.consumer ?? "", status: q.status ?? "" };
  const metrics = q.metrics ?? [];
  const to = (patch: Partial<TrafficState>) => trafficHref(project, { ...q, ...patch });
  const valueText = (f: ScopeField, v: string) =>
    f === "app" ? (apps ? appName(apps, v) : v) : f === "consumer" ? (consumers.find((c) => c.value === v)?.label ?? v) : f === "status" ? statusText(v) : v;
  // Every condition in force as one pill: the scope's, then the metric conditions.
  const pills: FilterPill[] = [
    ...FIELDS.flatMap((f) => (current[f.key] ? [{ key: f.key, label: f.label, op: "=", value: valueText(f.key, current[f.key]), mono: f.mono, without: to({ [f.key]: "" }) }] : [])),
    ...metrics.map((m) => ({ key: m.field, label: metricLabel(m.field), op: OP_SYMBOL[m.op], value: metricValueText(m), without: to({ metrics: metrics.filter((x) => x.field !== m.field) }) })),
  ];

  const valuesOf = (f: ScopeField): Option[] =>
    f === "env"
      ? environments.map((e) => ({ value: e, label: e }))
      : f === "app"
        ? (apps ?? []).map((a) => ({ value: a.id.toLowerCase(), label: a.name }))
        : f === "method"
          ? methods
          : f === "consumer"
            ? consumers
            : f === "status"
              ? statuses
              : paths;
  const statusCodes = statuses.map((o) => o.value).filter((v) => /^\d{3}$/.test(v));
  // Status adds to (or takes from) the list, as Explore's Level and Status ticks; the rest set one value.
  const statusOption = (o: Option) => {
    const level = o.value.includes("xx");
    return {
      ...o,
      on: level ? levelState(current.status, o.value.split(",")) === "on" : codeOn(current.status, o.value),
      href: to({ status: level ? toggleLevel(current.status, o.value.split(",")) : toggleCode(current.status, o.value, statusCodes) }),
      icon: statusIcon(o.value),
    };
  };
  const fields: FilterField[] = [
    ...FIELDS.filter((f) => f.key !== "app" || (apps && apps.length > 0)).map((f) => ({
      ...f,
      icon: <FieldIcon field={f.key} />,
      options: valuesOf(f.key).map((o) => (f.key === "status" ? statusOption(o) : { ...o, on: current[f.key] === o.value, href: to({ [f.key]: o.value }) })),
    })),
    ...METRIC_FIELDS.map((m) => ({
      key: m.key as MetricField,
      label: m.label,
      icon: <FilterIcon name="gauge" />,
      metric: { field: m.key, href: (c: (typeof metrics)[number]) => to({ metrics: [...metrics.filter((x) => x.field !== m.key), c] }) },
    })),
  ];
  return (
    <FilterBar
      label="Filter traffic"
      placeholder="Filter by Environment, Method, Endpoint, Consumer, Requests, 4xx, p95…"
      prompt="Filter by App, Method, Endpoint, Consumer, Status, p95…"
      rowsName="Endpoints"
      metricTag="(endpoints)"
      fields={fields}
      pills={pills}
      time={<TrafficTimePill project={project} query={q} />}
      // The range shows as a pill only while it is not the default 24 hours, as in Explore.
      showTime={rangeIsSet({ range: q.range as ExploreRange, from: q.from || undefined, to: q.to || undefined })}
      clear={to({ env: "", app: "", method: "", path: "", consumer: "", status: "", metrics: [] })}
    />
  );
}
