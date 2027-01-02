"use client";

import Link from "next/link";
import { windowAround } from "@/lib/explore-detail";
import { exploreUrl } from "@/lib/explore-query";
import type { NamedApp } from "@/lib/identity";
import { type DrawerTab, requestPageUrl } from "@/lib/request-detail";
import { AppNamesProvider } from "./app-names";
import type { FilterApi } from "./field-actions";
import { RequestPanel } from "./request-panel";

/**
 * A request's own page (Figma 5.14 P1–P4): a crumb back to Explore, then the drawer's panel in
 * the page's flow. The tab in view is kept in the URL (`?tab=`), so a copied address opens on it.
 * There is no list behind the page, so a value's Show only this / Exclude (and a time's window)
 * open Explore with that filter instead of changing this page.
 */
export function RequestPage({ project, id, tab, apps }: { project: string; id: string; tab?: DrawerTab; apps: readonly NamedApp[] | null }) {
  const api: FilterApi = {
    conds: [],
    setConds: (conds) => window.location.assign(exploreUrl(project, { conds })),
    setWindow: (from, to) => window.location.assign(exploreUrl(project, { from, to, conds: [] })),
  };
  return (
    <AppNamesProvider apps={apps}>
      <div className="page rqp">
        <nav className="rqp-crumbs" aria-label="Breadcrumb">
          <Link href={exploreUrl(project, {})}>Explore</Link>
          <span aria-hidden="true">/</span>
          <span aria-current="page">Request</span>
        </nav>
        <div className="exd-sheet exd-page">
          <RequestPanel
            project={project}
            id={id}
            row={null}
            api={api}
            mode="page"
            initialTab={tab}
            onTab={(t) => window.history.replaceState(window.history.state, "", requestPageUrl(project, id, t))}
            exploreHref={(r) => exploreUrl(project, { ...(windowAround(r.timestamp, 5) ?? {}), conds: [], id })}
          />
        </div>
      </div>
    </AppNamesProvider>
  );
}
