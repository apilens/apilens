"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AppHeader as Header } from "@/lib/app-page";
import { appsHref, finishSetupHref } from "@/lib/apps-list";
import { exploreHrefFor } from "@/lib/explore";
import { connectPath } from "@/lib/landing";
import { trafficHref } from "@/lib/traffic";
import { Icon } from "../icons";
import { RailIcon } from "../shell/rail-icons";
import { AppRowMenu } from "./app-row-menu";
import "../explore/explore.css";
import "./apps.css";

/**
 * The top of an app's page (Figma 5.15 B1–B4): a crumb back to Apps, the app's name (New while an
 * SDK-created app is unacknowledged), Open in Traffic and Open in Explore narrowed to the app, and
 * the actions ⋯ for admins (Keep, Archive, Delete; archiving or deleting goes back to the list).
 * Under it, one row of facts in plain words: state (red or amber only when something is wrong),
 * SDK, framework, runtime, environments and when the first data arrived. An app still waiting for
 * its first data offers Connect an app instead of the links.
 */
export function AppHeader({
  project,
  app,
  mergeTargets = [],
  suggest = null,
}: {
  project: string;
  app: Header;
  /** The project's other active apps, for Merge into…. */
  mergeTargets?: { id: string; slug: string }[];
  /** The app this one's name is probably a typo of. */
  suggest?: string | null;
}) {
  const router = useRouter();
  const waiting = app.status === "waiting";
  const facts: [string, string][] = [
    ["SDK", app.sdk],
    ["Framework", app.framework],
    ["Runtime", app.runtime],
    ["Environments", app.environments.length ? app.environments.join(", ") : "—"],
    ["First data", app.firstData],
  ];
  return (
    <header className="tr-head ap-head">
      <div className="exr-head">
        <h1 className="exr-title ap-crumbs">
          <Link className="ap-crumbs__up" href={appsHref(project)}>
            Apps
          </Link>
          <span className="ap-crumbs__sep" aria-hidden="true">
            /
          </span>
          <span className="ap-crumbs__name" title={app.slug}>
            {app.name}
          </span>
          {app.isNew ? <span className="ah-badge ah-badge--accent">New</span> : null}
        </h1>
        <div className="exr-head__end" role="toolbar" aria-label="App actions">
          {waiting ? (
            <Link className="ah-btn ah-btn--primary ah-btn--sm" href={finishSetupHref(connectPath(project), app)}>
              Finish setup
            </Link>
          ) : (
            <>
              <Link className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" href={trafficHref(project, { app: app.id })}>
                <RailIcon name="api" className="ap-head__ic" />
                Open in Traffic
              </Link>
              <Link className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" href={exploreHrefFor(project, { range: "1h", app: app.id })}>
                <Icon name="explore" />
                Open in Explore
              </Link>
            </>
          )}
          <AppRowMenu project={project} id={app.id} slug={app.slug} isNew={app.isNew} isDefault={app.isDefault}
            className="ap-head__more"
            mergeTargets={mergeTargets}
            suggest={suggest}
            onGone={() => router.push(appsHref(project))}
          />
        </div>
      </div>
      <dl className={`ap-facts is-${app.tone}`}>
        <div className="ap-fact ap-fact--status">
          <dt>Status</dt>
          <dd>{app.statusText}</dd>
        </div>
        {facts.map(([k, v]) => (
          <div key={k} className="ap-fact">
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </header>
  );
}
