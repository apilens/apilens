"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AppHeader as Header, AppPageBody } from "@/lib/app-page";
import { appsHref, finishSetupHref } from "@/lib/apps-list";
import { exploreHrefFor } from "@/lib/explore";
import { connectPath } from "@/lib/landing";
import { trafficHref } from "@/lib/traffic";
import { FrameworkLogo } from "../connect/framework-logo";
import { Icon } from "../icons";
import { RailIcon } from "../shell/rail-icons";
import { AppRowMenu } from "./app-row-menu";
import "../explore/explore.css";
import "./apps.css";

/**
 * The top of an app's page (Figma 5.15 "App page · redesign"): a crumb back to Apps, the
 * framework's mark, the app's name with one word on how it is (`2 things need you` in red,
 * `Healthy`), and its stack (`FastAPI · Python SDK 0.6.1 · Python 3.12.4`). Open in Traffic and
 * Open in Explore narrowed to the app, and the ⋯ actions for admins (Keep, Merge into…, Archive,
 * Delete). An app still waiting for its first data offers Finish setup instead of the links.
 */
export function AppHeader({
  project,
  app,
  headline,
  logo,
  stack,
  mergeTargets = [],
  suggest = null,
}: {
  project: string;
  app: Header;
  headline: AppPageBody["headline"];
  /** The framework's (or language's) logo, null for the code icon. */
  logo: string | null;
  stack: string;
  /** The project's other active apps, for Merge into…. */
  mergeTargets?: { id: string; slug: string }[];
  /** The app this one's name is probably a typo of. */
  suggest?: string | null;
}) {
  const router = useRouter();
  const waiting = app.status === "waiting";
  return (
    <header className="apx-head">
      <nav className="apx-crumbs" aria-label="Breadcrumb">
        <Link href={appsHref(project)}>Apps</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page" title={app.slug}>
          {app.name}
        </span>
      </nav>
      <div className="apx-head__row">
        <span className="apx-mark" aria-hidden="true">
          <FrameworkLogo name={logo} />
        </span>
        <div className="apx-head__text">
          <h1 className="apx-title">
            <span className="apx-title__name">{app.name}</span>
            {app.isNew ? <span className="ah-badge ah-badge--accent">New</span> : null}
            <span className={`apx-title__state is-${headline.tone}`}>{headline.text}</span>
          </h1>
          {stack ? <p className="apx-stack">{stack}</p> : null}
        </div>
        <div className="apx-head__end" role="toolbar" aria-label="App actions">
          {waiting ? (
            <Link className="ah-btn ah-btn--primary ah-btn--sm" href={finishSetupHref(connectPath(project), app)}>
              Finish setup
            </Link>
          ) : (
            <>
              <Link className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" href={trafficHref(project, { app: app.id })}>
                <RailIcon name="api" className="apx-head__ic" />
                Open in Traffic
              </Link>
              <Link className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" href={exploreHrefFor(project, { range: "1h", app: app.id })}>
                <Icon name="explore" />
                Open in Explore
              </Link>
            </>
          )}
          <AppRowMenu
            project={project}
            id={app.id}
            slug={app.slug}
            isNew={app.isNew}
            isDefault={app.isDefault}
            className="ap-head__more"
            mergeTargets={mergeTargets}
            suggest={suggest}
            onGone={() => router.push(appsHref(project))}
          />
        </div>
      </div>
    </header>
  );
}
