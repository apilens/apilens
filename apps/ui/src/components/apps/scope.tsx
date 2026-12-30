"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useOptimistic, useState, useTransition } from "react";
import { saveAppsLayout } from "@/app/project/[project]/apps/actions";
import { type AppsFacets, type AppsFilter, type AppsLayout, type AppsQuery, appsHref, toggled } from "@/lib/apps";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import { TRAFFIC_RANGES, type TrafficState } from "@/lib/traffic";
import { METRIC_FIELDS, type MetricCond, OP_SYMBOL, metricLabel, metricValueText } from "@/lib/traffic-metrics";
import { Icon } from "../icons";
import { FilterBar, type FilterField, type FilterPill } from "../explore/filter-bar";
import { FieldIcon, FilterIcon } from "../explore/filter-icons";
import { SideToggle } from "../explore/side-toggle";
import { ExploreTimeRange, type RangePick, TimeRangePill } from "../explore/time-range";
import { Segmented } from "../settings/settings";
import { TrafficScopeSelect } from "../traffic/scope-select";
import "../explore/explore.css";

/** Applies a pick of Explore's date picker: a preset as the range, anything else as a window. */
function useAppsRange(project: string, q: TrafficState, slug?: string): (r: RangePick) => void {
  const router = useRouter();
  return (r) => {
    const s = pickedScope(r, TRAFFIC_RANGES);
    router.push(appsHref(project, "range" in s ? { ...q, range: s.range as TrafficState["range"], from: "", to: "" } : { ...q, ...s }, slug));
  };
}

/** The filter panel's Time range, exactly Explore's. */
export function AppsTimeRange({ project, query: q }: { project: string; query: TrafficState }) {
  return <ExploreTimeRange query={asExploreQuery(q)} onRange={useAppsRange(project, q)} />;
}

/**
 * The header of the Apps pages, Explore's and Traffic's two rows: the title with the environment
 * beside it and the page's actions at the end, then the time range pill with `summary` at the end.
 * With `slug` the picks stay on that app's page.
 */
export function AppsHeader({ project, slug, query: q, envCounts, title, summary, actions, facets }: { project: string; slug?: string; query: TrafficState & Partial<AppsFilter>; envCounts: { value: string; label: string; count: number }[] | null; title: string; summary?: string; actions?: ReactNode; /** What the list can be filtered by, on the page with the filter panel (AppsMenu). */ facets?: AppsFacets | null }) {
  const time = <TimeRangePill query={asExploreQuery(q)} onRange={useAppsRange(project, q, slug)} />;
  return (
    <div className="ap-head">
      <div className="exr-head">
        <h1 className="exr-title">{title}</h1>
        <div className="exr-scopes" role="group" aria-label="Scope">
          <TrafficScopeSelect project={project} query={q} field="env" values={envCounts} apps={null} hrefFor={(env) => appsHref(project, { ...q, env }, slug)} />
        </div>
        {actions ? <div className="exr-head__end">{actions}</div> : null}
      </div>
      <div className="exr-tools">
        {facets ? (
          <>
            <SideToggle storageKey="apilens.apps.facets.hidden" />
            <span className="exr-divider" aria-hidden="true" />
          </>
        ) : null}
        <div className="exr-filter">
          {facets ? (
            <AppsFilterBar project={project} query={{ state: [], sdk: [], ...q }} facets={facets} envCounts={envCounts} time={time} />
          ) : (
            <ul className="exp-pills" aria-label="Active filters">
              {time}
            </ul>
          )}
        </div>
        {summary ? <p className="ap-sum">{summary}</p> : null}
      </div>
    </div>
  );
}

/** The list's filter bar, Traffic's: State, SDK and environment to pick, and the numbers to compare. */
function AppsFilterBar({ project, query: q, facets, envCounts, time }: { project: string; query: AppsQuery; facets: AppsFacets; envCounts: { value: string; count: number }[] | null; time: ReactNode }) {
  const to = (patch: Partial<AppsQuery>) => appsHref(project, { ...q, ...patch });
  const metrics = q.metrics ?? [];
  const named = (list: { value: string; label: string }[], picked: readonly string[]) => list.filter((v) => picked.includes(v.value)).map((v) => v.label).join(", ");
  const sdkIcon = <Icon name="box" />;
  const stateIcon = (tone: string) => (
    <span className={`ap-state--${tone}`}>
      <span className="ap-dot ap-dot--block" aria-hidden="true" />
    </span>
  );
  const pills: FilterPill[] = [
    { key: "env", label: "Environment", op: "=", value: q.env, without: to({ env: "" }) },
    { key: "state", label: "State", op: "=", value: named(facets.state, q.state), without: to({ state: [] }) },
    { key: "sdk", label: "SDK", op: "=", value: named(facets.sdk, q.sdk), without: to({ sdk: [] }) },
    ...metrics.map((m) => ({ key: m.field, label: metricLabel(m.field), op: OP_SYMBOL[m.op], value: metricValueText(m), without: to({ metrics: metrics.filter((x) => x.field !== m.field) }) })),
  ].filter((p) => p.value);
  const fields: FilterField[] = [
    { key: "state", label: "State", icon: <FieldIcon field="status" />, options: facets.state.map((s) => ({ ...s, on: q.state.includes(s.value), href: to({ state: toggled(q.state, s.value) }), icon: stateIcon(s.tone) })) },
    { key: "sdk", label: "SDK", icon: sdkIcon, options: facets.sdk.map((s) => ({ ...s, on: q.sdk.includes(s.value), href: to({ sdk: toggled(q.sdk, s.value) }) })) },
    { key: "env", label: "Environment", icon: <FieldIcon field="env" />, options: (envCounts ?? []).map((e) => ({ value: e.value, label: e.value, count: e.count, on: q.env === e.value, href: to({ env: e.value }) })) },
    ...METRIC_FIELDS.map((m) => ({ key: m.key, label: m.label, icon: <FilterIcon name="gauge" />, metric: { field: m.key, href: (c: MetricCond) => to({ metrics: [...metrics.filter((x) => x.field !== m.key), c] }) } })),
  ];
  return (
    <FilterBar
      label="Filter apps"
      placeholder="Filter by State, SDK, Environment, Requests, 5xx, p95…"
      prompt="Filter by State, SDK, Environment, Requests, 5xx, p95…"
      rowsName="Apps"
      fields={fields}
      pills={pills}
      time={time}
      showTime
      clear={to({ env: "", state: [], sdk: [], metrics: [] })}
    />
  );
}

/** Cards or List; the pick is saved to the user's account, so it follows them to any browser. */
export function AppsLayoutSwitch({ layout }: { layout: AppsLayout }) {
  const [shown, setShown] = useOptimistic(layout);
  const [failed, setFailed] = useState(false);
  const [, startTransition] = useTransition();
  return (
    <>
      <Segmented
        label="Layout"
        value={shown}
        options={[
          { value: "cards", label: "Cards" },
          { value: "list", label: "List" },
        ]}
        onChange={(v) =>
          startTransition(async () => {
            setShown(v);
            const { ok } = await saveAppsLayout(v).catch(() => ({ ok: false }));
            startTransition(() => setFailed(!ok));
          })
        }
      />
      {failed ? (
        <span className="st-status st-status--err" role="alert">
          Couldn’t save the layout. Try again.
        </span>
      ) : null}
    </>
  );
}
