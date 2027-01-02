import Link from "next/link";
import type { ReactNode } from "react";
import { appHref } from "@/lib/app-page";
import { type AppListRow, type Attention, type AttentionLinks, appStack, appsHref, attentionFor, finishSetupHref, groupOf, guideFor, inactiveAppText, listSummary } from "@/lib/apps-list";
import type { AppEnvironmentReport, ManagedApp } from "@/lib/identity";
import { connectPath } from "@/lib/landing";
import { LINKS } from "@/lib/links";
import { projectHref } from "@/lib/routes";
import { Icon } from "../icons";
import { FrameworkLogo } from "../connect/framework-logo";
import { ErrorState } from "../states";
import { RestoreApp } from "./app-row-menu";
import "./apps.css";

/** What the page says when the apps could not be read. */
export const APPS_LOAD_FAILED = "Apps could not be loaded.";

/**
 * `/project/<project>/apps` (Figma 5.15 "Apps list · redesign", R1–R3): the project's apps as three
 * plain groups in one 960px column. **Needs attention** first, worst first: the app, the problem in
 * plain words (the only coloured text: red when data is not arriving, amber when it is at risk,
 * accent for a new app), one sentence of why, and one action that fixes it. Then **Running fine**
 * (called **All apps** when nothing needs attention): identity first (framework logo, name, stack),
 * then environments, version, live instances and last heartbeat; the whole row opens the app. Then
 * **Waiting for first data** with Finish setup. An environment switch and Connect an app sit in the
 * header; archived, merged and deleted apps fold behind a link at the bottom. Traffic numbers stay
 * on Traffic. `rows` is null when the apps could not be read.
 */
export function AppsView({
  project,
  projectName,
  env,
  environments,
  rows,
  reports,
  inactive,
  archivedOpen,
  trafficFailed = false,
  now,
  tz,
}: {
  project: string;
  projectName: string;
  /** The environment shown, "" for all. */
  env: string;
  environments: string[];
  rows: AppListRow[] | null;
  /** What each app's SDKs reported at startup, by app id (absent when unread). */
  reports: Map<string, AppEnvironmentReport[]>;
  inactive: ManagedApp[];
  archivedOpen: boolean;
  /** `/traffic/apps` could not be read: no app's reporting state is known. */
  trafficFailed?: boolean;
  now: number;
  tz: string;
}) {
  const shown = rows ? rows.filter((r) => !env || r.environments.length === 0 || r.environments.includes(env)) : null;
  const attention = (shown ?? []).filter((r) => groupOf(r) === "attention");
  const fine = (shown ?? []).filter((r) => groupOf(r) === "fine");
  const waiting = (shown ?? []).filter((r) => groupOf(r) === "waiting");
  const fresh = rows !== null && rows.every((r) => r.status === "waiting") && inactive.length === 0;
  const slugs = (rows ?? []).map((r) => r.slug);
  const newestFramework = (id: string) => {
    const rs = reports.get(id) ?? [];
    return rs.reduce<AppEnvironmentReport | undefined>((a, x) => (!a || x.received_at > a.received_at ? x : a), undefined)?.framework;
  };
  const links = (r: AppListRow): AttentionLinks => ({
    app: appHref(project, r.slug),
    sdkSetup: projectHref(project, "settings", "sdk"),
    stats: `${projectHref(project, "settings", "stats")}?app=${encodeURIComponent(r.slug)}#apps`,
    docs: LINKS.docs.replace(/\/$/, ""),
    guide: guideFor(newestFramework(r.id)),
  });
  return (
    <div className="page ap2">
      <div className="ap2-col">
        <header className="ap2-head">
          <div className="ap2-head__text">
            <h1 className="ap2-title">Apps</h1>
            <p className="ap2-sub">{fresh ? "An app shows up here the first time an SDK sends data with its name." : shown ? listSummary(shown, projectName) : ""}</p>
          </div>
          {!fresh && environments.length > 1 ? (
            <nav className="ap2-envs" aria-label="Environment">
              {["", ...environments].map((e) => (
                <Link key={e || "all"} className="ap2-env" href={appsHref(project, { env: e, archived: archivedOpen })} aria-current={env === e ? "page" : undefined} scroll={false}>
                  {e || "All environments"}
                </Link>
              ))}
            </nav>
          ) : null}
          <Link className={`ah-btn ah-btn--sm ${fresh ? "ah-btn--primary" : "ah-btn--secondary"}`} href={connectPath(project)}>
            <Icon name="plus" />
            Connect an app
          </Link>
        </header>

        {rows === null ? (
          <ErrorState text={APPS_LOAD_FAILED} href={appsHref(project, { env })} />
        ) : (
          <>
            {trafficFailed ? (
              <p className="ap2-note" role="status">
                Which apps are reporting couldn’t be read, so problems may be missing below.{" "}
                <Link className="cp-link" href={appsHref(project, { env, archived: archivedOpen })}>
                  Try again
                </Link>
              </p>
            ) : null}
            {attention.length > 0 ? (
              <Group title="Needs attention" count={attention.length} hint="Worst first">
                <ul className="ap2-list">
                  {attention.map((r) => (
                    <AttentionItem
                      key={r.id}
                      row={r}
                      attention={attentionFor(r, links(r), slugs, now, tz) as Attention}
                      href={appHref(project, r.slug)}
                      logo={appStack(r, reports.get(r.id) ?? null).logo}
                    />
                  ))}
                </ul>
              </Group>
            ) : null}

            {fine.length > 0 ? (
              <Group title={attention.length ? "Running fine" : "All apps"} count={fine.length}>
                <div className="ap2-list" role="table" aria-label={attention.length ? "Running fine" : "All apps"}>
                  <div className="ap2-row ap2-row--head" role="row">
                    <span role="columnheader">App</span>
                    <span role="columnheader">Environments</span>
                    <span role="columnheader">Version</span>
                    <span role="columnheader" className="ap2-num">
                      Instances
                    </span>
                    <span role="columnheader" className="ap2-num">
                      Last seen
                    </span>
                  </div>
                  {fine.map((r) => (
                    <AppRow key={r.id} row={r} href={appHref(project, r.slug)} stack={appStack(r, reports.get(r.id) ?? null)} />
                  ))}
                </div>
              </Group>
            ) : null}

            {waiting.length > 0 ? (
              <Group title="Waiting for first data" count={waiting.length}>
                <div className="ap2-list" role="table" aria-label="Waiting for first data">
                  {waiting.map((r) => (
                    <div key={r.id} className="ap2-row ap2-row--waiting" role="row">
                      <span className="ap2-id" role="cell">
                        <Mark logo={null} />
                        <span className="ap2-id__text">
                          <Link className="ap2-name" href={appHref(project, r.slug)}>
                            {r.name}
                          </Link>
                          <span className="ap2-stack">{r.isDefault ? "The project’s default app · no SDK has sent data yet" : "No SDK has sent data yet"}</span>
                        </span>
                      </span>
                      <span className="ap2-num" role="cell">
                        <Link className="cp-link" href={finishSetupHref(connectPath(project), r)}>
                          Finish setup
                        </Link>
                      </span>
                    </div>
                  ))}
                </div>
              </Group>
            ) : null}

            {shown && shown.length === 0 && env ? (
              <p className="ap2-note">
                No app reports from {env}.{" "}
                <Link className="cp-link" href={appsHref(project)}>
                  Show all environments
                </Link>
              </p>
            ) : null}

            {inactive.length > 0 ? (
              <section className="ap2-foot" aria-label="Archived and merged apps">
                <Link className="cp-link" href={appsHref(project, { env, archived: !archivedOpen })} scroll={false} aria-expanded={archivedOpen}>
                  {inactive.length} archived or merged {inactive.length === 1 ? "app" : "apps"}
                </Link>
                <span className="ap2-foot__hint"> · their data is kept</span>
                {archivedOpen ? (
                  <ul className="ap2-list ap2-inactive">
                    {inactive.map((a) => (
                      <li key={a.id} className="ap2-inactive__row">
                        <span className="ap2-inactive__name">{a.name || a.slug}</span>
                        <span className="ap2-inactive__state">{inactiveAppText(a, tz)}</span>
                        {a.state === "archived" || (a.state === "deleted" && a.restorable_until) ? <RestoreApp project={project} id={a.id} /> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function Group({ title, count, hint, children }: { title: string; count: number; hint?: string; children: ReactNode }) {
  return (
    <section className="ap2-group" aria-label={title}>
      <h2 className="ap2-group__title">
        {title}
        <span className="ap2-group__count">{count}</span>
        {hint ? <span className="ap2-group__hint">{hint}</span> : null}
      </h2>
      {children}
    </section>
  );
}

/** The framework's monochrome logo on a quiet tile (the code icon when unknown). */
function Mark({ logo }: { logo: string | null }) {
  return (
    <span className="ap2-mark" aria-hidden="true">
      <FrameworkLogo name={logo} />
    </span>
  );
}

function AttentionItem({ row, attention: a, href, logo }: { row: AppListRow; attention: Attention; href: string; logo: string | null }) {
  return (
    <li className={`ap2-att is-${row.status === "new" ? "new" : row.tone}`}>
      <Mark logo={logo} />
      <div className="ap2-att__text">
        <p className="ap2-att__line">
          <Link className="ap2-name" href={href}>
            {row.name}
          </Link>
          <span className="ap2-att__problem">{a.problem}</span>
        </p>
        <p className="ap2-att__detail">{a.detail}</p>
      </div>
      {a.action.external ? (
        <a className="ah-btn ah-btn--secondary ah-btn--sm" href={a.action.href} target="_blank" rel="noreferrer">
          {a.action.label}
        </a>
      ) : (
        <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={a.action.href}>
          {a.action.label}
        </Link>
      )}
    </li>
  );
}

function AppRow({ row: r, href, stack }: { row: AppListRow; href: string; stack: { text: string; logo: string | null } }) {
  return (
    <Link className="ap2-row" href={href} role="row">
      <span className="ap2-id" role="cell">
        <Mark logo={stack.logo} />
        <span className="ap2-id__text">
          <span className="ap2-name">
            {r.name}
            {r.isNew ? <span className="ah-badge ah-badge--accent">New</span> : null}
          </span>
          {stack.text ? <span className="ap2-stack">{stack.text}</span> : null}
        </span>
      </span>
      <span className="ap2-dim" role="cell" title={r.environments.join(", ")}>
        {r.environments.join(", ") || "—"}
      </span>
      <span className={`ap2-version${r.version === "—" ? " ap2-dim" : ""}`} role="cell">
        {r.version === "—" ? "Not set" : r.version}
      </span>
      <span className="ap2-num ap2-dim" role="cell">
        {r.instances}
      </span>
      <span className="ap2-num ap2-dim" role="cell">
        {r.lastSeen}
      </span>
    </Link>
  );
}
