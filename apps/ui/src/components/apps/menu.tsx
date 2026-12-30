import Link from "next/link";
import { type AppsFacets, type AppsQuery, appsHref, toggled } from "@/lib/apps";
import { SidePanel } from "../shell/side-panel";
import { Item } from "../traffic/facet-item";
import { Section } from "../traffic/menu";
import { AppsTimeRange } from "./scope";
import "../explore/explore.css";
import "../traffic/traffic.css";

/**
 * The Apps page's filters, Explore's facet panel: the time range, then State and SDK, each value
 * with how many apps have it under the other filter. A value is a link; several can be ticked.
 */
export function AppsMenu({ project, query: q, facets }: { project: string; query: AppsQuery; facets: AppsFacets }) {
  const row = (field: "state" | "sdk", value: string, label: string, count: number, tone?: string) => {
    const on = (q[field] as readonly string[]).includes(value);
    const to = (values: readonly string[]) => appsHref(project, { ...q, [field]: values });
    return (
      <Item
        key={value}
        on={on}
        href={to(toggled(q[field], value))}
        only={to([value])}
        label={label}
        count={count}
        unit={count === 1 ? "app" : "apps"}
        body={
          tone ? (
            <span className={`ap-state ap-state--${tone} ap-facet`}>
              <span className="ap-dot" aria-hidden="true" />
              {label}
            </span>
          ) : undefined
        }
      />
    );
  };
  return (
    <SidePanel
      title="Apps"
      actions={
        q.state.length + q.sdk.length + (q.metrics ?? []).length > 0 ? (
          <Link className="exf-reset" href={appsHref(project, { ...q, state: [], sdk: [], metrics: [] })} scroll={false} prefetch={false}>
            Reset
          </Link>
        ) : null
      }
    >
      <div className="exf exf--x" role="region" aria-label="Filters">
        <div className="exf-scroll">
          <AppsTimeRange project={project} query={q} />
          <Section title="State">
            <ul className="exf-list tr-flist">{facets.state.map((s) => row("state", s.value, s.label, s.count, s.tone))}</ul>
          </Section>
          <Section title="SDK">
            {facets.sdk.length === 0 ? <p className="tr-fnote">No app has reported its SDK yet.</p> : <ul className="exf-list tr-flist">{facets.sdk.map((s) => row("sdk", s.value, s.label, s.count))}</ul>}
          </Section>
        </div>
      </div>
    </SidePanel>
  );
}
