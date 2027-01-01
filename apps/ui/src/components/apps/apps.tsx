import Link from "next/link";
import { appHref } from "@/lib/app-page";
import { type AppListRow, type AppsQuery, NO_VALUE, appsHref, attentionSummary, inactiveAppText } from "@/lib/apps-list";
import type { ManagedApp } from "@/lib/identity";
import { connectPath } from "@/lib/landing";
import { LINKS } from "@/lib/links";
import { Icon } from "../icons";
import { ErrorState } from "../states";
import { AppRowMenu, RestoreApp } from "./app-row-menu";
import { AppsToolbar } from "./apps-toolbar";
import "../traffic/traffic.css";
import "./apps.css";

/** What the page says when the apps could not be read. */
export const APPS_LOAD_FAILED = "Apps could not be loaded.";

/**
 * `/project/<project>/apps` (Figma 5.15 "Apps list · step 1", Explore's layout): what is running and
 * whether its data reaches us, one row per app, the ones that need someone first. A row says its
 * state in words (red when data is not arriving, amber when it is at risk, nothing else coloured),
 * the environments and versions it runs, live instances, SDK, last heartbeat and requests per
 * minute over the last hour. Traffic, errors and latency are Traffic's and Explore's. Archived,
 * merged and deleted apps fold under the list. Until an app has sent data (every project has a
 * default app) the page is "No apps yet" with Connect an app. `rows` is null when the apps could not
 * be read; `shown` is what the filters keep.
 */
export function AppsView({
  project,
  query: q,
  rows,
  shown,
  inactive,
  environments,
  tz,
}: {
  project: string;
  query: AppsQuery;
  rows: AppListRow[] | null;
  shown: AppListRow[];
  inactive: ManagedApp[];
  environments: [string, number][] | null;
  tz: string;
}) {
  const filtered = q.status.length > 0 || q.sdk.length > 0 || Boolean(q.q) || Boolean(q.env);
  return (
    <div className="page tr ap">
      {rows !== null && rows.every((r) => r.status === "waiting") && inactive.length === 0 ? (
        <>
          <div className="tr-head">
            <div className="exr-head">
              <h1 className="exr-title">Apps</h1>
            </div>
          </div>
          <div className="ap-empty">
            <h2 className="ap-empty__title">No apps yet</h2>
            <p className="ap-empty__body">An app shows up here the first time an SDK sends data with its name. Connect one and it appears within a few seconds.</p>
            <p className="ap-empty__actions">
              <Link className="ah-btn ah-btn--primary ah-btn--sm" href={connectPath(project)}>
                Connect an app
              </Link>
              <a className="cp-link" href={`${LINKS.docs}/quickstart`} target="_blank" rel="noreferrer">
                Read the setup guide
              </a>
            </p>
          </div>
        </>
      ) : (
        <>
          <AppsToolbar project={project} query={q} environments={environments} />
          {rows === null ? (
            <ErrorState text={APPS_LOAD_FAILED} href={appsHref(project, q)} />
          ) : (
            <>
              <p className="ap-summary">
                <span>{filtered ? `${shown.length} of ${attentionSummary(rows)}` : attentionSummary(rows)}</span>
                <span className="ap-summary__hint">Needs attention first</span>
              </p>
              <div className="tr-tablewrap">
                <div className="tr-scroll">
                  {shown.length === 0 ? (
                    <p className="tr-empty" role="status">
                      No apps match these filters.{" "}
                      <Link className="cp-link" href={appsHref(project, { archived: q.archived })}>
                        Clear the filters
                      </Link>
                    </p>
                  ) : (
                    <AppsTable project={project} rows={shown} />
                  )}
                  {inactive.length > 0 ? <Inactive project={project} query={q} apps={inactive} tz={tz} /> : null}
                </div>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

function AppsTable({ project, rows }: { project: string; rows: AppListRow[] }) {
  return (
    <table className="tr-table ap-table" aria-label="Apps">
      <thead>
        <tr>
          <th scope="col">App</th>
          <th scope="col">Status</th>
          <th scope="col">Environments</th>
          <th scope="col">Version</th>
          <th scope="col" className="tbl-num">
            Instances
          </th>
          <th scope="col">SDK</th>
          <th scope="col" className="ap-seen">
            Last seen
          </th>
          <th scope="col" className="tbl-num">
            Req/min
          </th>
          <th scope="col" className="ap-menu-col">
            <span className="tr-vh">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className={`tr-row ap-row is-${r.tone}`}>
            <td data-label="App" className="ap-name">
              <Link className="ap-name__text ap-name__link" href={appHref(project, r.slug)} title={r.slug}>
                {r.name}
              </Link>
              {r.isNew ? <span className="ah-badge ah-badge--accent ap-new">New</span> : null}
            </td>
            <td data-label="Status" className="ap-status">
              {r.statusText}
            </td>
            <td data-label="Environments" className="ap-dim" title={r.environments.join(", ") || undefined}>
              {r.environments.length ? r.environments.join(", ") : NO_VALUE}
            </td>
            <td data-label="Version" className="ap-version">
              {r.version}
            </td>
            <td data-label="Instances" className="tbl-num">
              {r.instances}
            </td>
            <td data-label="SDK" className="ap-dim" title={r.sdk}>
              {r.sdk}
            </td>
            <td data-label="Last seen" className="ap-dim ap-seen">
              {r.lastSeen}
            </td>
            <td data-label="Req/min" className="tbl-num">
              <span className="ap-rpm">
                {r.points.some((p) => p > 0) ? <Spark points={r.points} /> : null}
                {r.rpm}
              </span>
            </td>
            <td className="ap-menu-col">
              <AppRowMenu project={project} id={r.id} slug={r.slug} isNew={r.isNew} isDefault={r.isDefault} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Requests per bucket of the last hour as small neutral bars (no axis, no colour). */
function Spark({ points }: { points: number[] }) {
  const last = points.slice(-12);
  const max = Math.max(...last, 1);
  const w = 32;
  const bar = w / last.length;
  return (
    <svg className="ap-spark" viewBox={`0 0 ${w} 14`} width={w} height={14} aria-hidden="true">
      {last.map((p, i) => {
        const h = Math.max(1, Math.round((p / max) * 14));
        // biome-ignore lint/suspicious/noArrayIndexKey: the buckets are positional.
        return <rect key={i} x={i * bar} y={14 - h} width={Math.max(1, bar - 1)} height={h} />;
      })}
    </svg>
  );
}

/** Archived, merged and deleted apps, folded under the list (Traffic's "Declared routes" row). */
function Inactive({ project, query: q, apps, tz }: { project: string; query: AppsQuery; apps: ManagedApp[]; tz: string }) {
  return (
    <section className="ap-inactive" aria-label="Archived and merged apps">
      <Link className="ap-inactive__toggle" href={appsHref(project, { ...q, archived: !q.archived })} scroll={false} prefetch={false} aria-expanded={q.archived}>
        <Icon name={q.archived ? "chevronDown" : "chevronRight"} />
        <span className="ap-inactive__title">Archived and merged apps</span>
        <span className="ap-inactive__count">{apps.length}</span>
        <span className="ap-inactive__hint">Not in the list above. Their data is kept.</span>
      </Link>
      {q.archived ? (
        <ul className="ap-inactive__list">
          {apps.map((a) => (
            <li key={a.id} className="ap-inactive__row">
              <span className="ap-inactive__name">{a.name || a.slug}</span>
              <span className="ap-inactive__state">{inactiveAppText(a, tz)}</span>
              {a.state === "archived" || (a.state === "deleted" && a.restorable_until) ? <RestoreApp project={project} id={a.id} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
