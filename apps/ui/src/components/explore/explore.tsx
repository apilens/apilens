import type { ReactNode } from "react";
import type { ExploreQuery } from "@/lib/explore-query";
import type { Environment, NamedApp, RequestRow, RequestTimeline, SavedView } from "@/lib/identity";
import { SidePanel } from "../shell/side-panel";
import { ExploreApp } from "./explore-app";
import { FACETS_ACTIONS_ID, FACETS_SLOT_ID } from "./slots";
import "./explore.css";
import "./explore-filter.css";
import "./explore-columns.css";

/**
 * `/project/<project>/explore` (#585; revamped after Supabase Unified Logs in #1052, #1061): every
 * request the SDK reported, newest first: one toolbar row (the filter box with the time range in
 * it), the 60px chart and a virtualised table, with the request in a drawer from the right. No
 * title row: the page's name heads its secondary sidebar (ExploreMenu). `rows` and `timeline` are
 * null when the API could not answer; so is `apps` (the project's apps, #975). `cursor` reads the
 * rows after these. `notice` sits above the toolbar (the onboarding reminder).
 */
export function ExploreView(props: {
  project: string;
  apps: NamedApp[] | null;
  /** Project settings › Environments (order, hidden); null when they could not be read. */
  environments?: Environment[] | null;
  query: ExploreQuery;
  rows: RequestRow[] | null;
  cursor: string;
  timeline: RequestTimeline | null;
  now: number;
  /** The project's saved Explore views; null when they could not be read. */
  views: SavedView[] | null;
  userId: string;
  /** A project admin, who may change and delete views shared with the project. */
  admin?: boolean;
  /** The saved view the URL names (`?view=`); null on a fresh visit. */
  view: string | null;
  notice?: ReactNode;
  /** The project's repository link (Project settings › Integrations); a GitHub one links releases and commits. */
  repositoryUrl?: string | null;
}) {
  return <ExploreApp {...props} />;
}

/**
 * Explore's secondary sidebar (#1061): the shell's SidePanel (#1051, the same width, 48px header,
 * borders and scroll as Project settings' menu) titled "Explore", whose body and header actions
 * are slots the page portals its facets and their Reset into, so they keep the page's state.
 */
export function ExploreMenu() {
  return (
    <SidePanel title="Explore" actions={<span id={FACETS_ACTIONS_ID} className="exf-actions" />}>
      <div id={FACETS_SLOT_ID} className="exf-slot" />
    </SidePanel>
  );
}
