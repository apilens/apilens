import Link from "next/link";
import type { ReactNode } from "react";
import { APP_STATUSES, type AppsQuery, STATUS_LABEL, appsHref, toggle } from "@/lib/apps-list";
import type { AppStatus } from "@/lib/apps-list";
import { Icon } from "../icons";
import { SidePanel } from "../shell/side-panel";
import { Item } from "../traffic/facet-item";
import "../explore/explore.css";
import "./apps.css";

/**
 * The Apps list's secondary sidebar, Explore's facet panel in look (as Traffic's): Status (the
 * row's state, worst first) and SDK, each value with its apps under the other filters. Values tick
 * (any mix), a row's Only keeps it alone, Reset clears every filter. The environment is the title
 * row's select. Counts are null when the apps could not be read.
 */
export function AppsMenu({
  project,
  query: q,
  status,
  sdk,
}: {
  project: string;
  query: AppsQuery;
  status: Record<AppStatus, number> | null;
  sdk: [string, number][] | null;
}) {
  const any = q.status.length > 0 || q.sdk.length > 0 || Boolean(q.q) || Boolean(q.env);
  return (
    <SidePanel
      title="Apps"
      actions={
        any ? (
          <Link className="exf-reset" href={appsHref(project, { archived: q.archived })} scroll={false} prefetch={false}>
            Reset
          </Link>
        ) : null
      }
    >
      <div className="exf exf--x" role="region" aria-label="Filters">
        <div className="exf-scroll">
          <Section title="Status">
            {status === null ? (
              <p className="tr-fnote">Couldn’t load these just now.</p>
            ) : (
              <ul className="exf-list tr-flist ap-flist--all">
                {APP_STATUSES.map((s) => (
                  <Item
                    key={s}
                    on={q.status.includes(s)}
                    href={appsHref(project, { ...q, status: toggle(q.status, s) })}
                    only={appsHref(project, { ...q, status: [s] })}
                    label={STATUS_LABEL[s]}
                    count={status[s]}
                    unit="apps"
                  />
                ))}
              </ul>
            )}
          </Section>
          <Section title="SDK">
            {sdk === null ? (
              <p className="tr-fnote">Couldn’t load these just now.</p>
            ) : sdk.length === 0 ? (
              <p className="tr-fnote">No SDK has reported yet.</p>
            ) : (
              <ul className="exf-list tr-flist">
                {sdk.map(([name, count]) => (
                  <Item
                    key={name}
                    on={q.sdk.includes(name)}
                    href={appsHref(project, { ...q, sdk: toggle(q.sdk, name) })}
                    only={appsHref(project, { ...q, sdk: [name] })}
                    label={name}
                    count={count}
                    unit="apps"
                  />
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>
    </SidePanel>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="exf-facet tr-facet" open>
      <summary className="exf-facet__head">
        <span className="exf-facet__title">
          <span className="tr-facet__btn">
            <Icon name="chevronRight" />
            <span className="exf-facet__name">{title}</span>
          </span>
        </span>
      </summary>
      <div className="exf-facet__body">{children}</div>
    </details>
  );
}
