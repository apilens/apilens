import Link from "next/link";
import type { ReactNode } from "react";
import { type ActivityFilters as Filters, type AUDIT_GROUPS, filtersQuery, groupLabel, hasFilters, retentionText } from "@/lib/audit";
import type { AuditEvent } from "@/lib/identity";
import { type SearchParams, trailHrefs } from "@/lib/pagination";
import { Notice } from "../notice";
import { Pagination } from "../pagination/pagination";
import { Footnote, SettingsCard, SettingsEmpty, SettingsPage, SettingsSkeleton } from "../settings/settings";
import { ActivityFilters, type PersonOption, type ProjectOption } from "./activity-filters";
import { ActivityFeed } from "./activity-feed";
import "../security/security.css";
import "./activity.css";

/** Access › Activity's page (Figma 09): the title, its lead and the export; the section menu is the layout's (#1051). */
export function ActivityFrame({ projectName, actions, children }: { projectName: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <SettingsPage wide title="Activity" lead={`Everything that changed in ${projectName} and who did it.`} actions={actions}>
      {children}
    </SettingsPage>
  );
}

/** While the log loads: placeholder rows. */
export function ActivitySkeleton() {
  return <SettingsSkeleton label="Loading the activity log" rows={6} />;
}

/**
 * A deep link without `audit.read` (on the organization's log: without being an owner or admin):
 * says so, instead of a blank page.
 */
export function ActivityNotAllowed({ scope = "project" }: { scope?: "project" | "org" }) {
  return (
    <SettingsCard>
      {scope === "org" ? (
        <SettingsEmpty title="Only owners and admins see the audit log">Ask an organization owner or admin if you need to know who changed what.</SettingsEmpty>
      ) : (
        <SettingsEmpty title="Only admins see activity">Ask a project admin if you need to know who changed what.</SettingsEmpty>
      )}
    </SettingsCard>
  );
}

/** The API could not answer. */
export function ActivityLoadFailed() {
  return <Notice tone="error">Couldn’t load the activity log. Reload the page to try again.</Notice>;
}

/**
 * "Export CSV": the log under the current filters, as a download. The export holds one kind of
 * change at a time, so with more it is disabled with the reason.
 */
export function ActivityExport({ exportPath, filters, exportable }: { exportPath: string; filters: Filters; exportable: boolean }) {
  const q = filtersQuery(filters);
  if (exportable) {
    return (
      <a className="ah-btn ah-btn--secondary ah-btn--sm" href={`${exportPath}${q ? `?${q}` : ""}`} download>
        Export CSV
      </a>
    );
  }
  return (
    <span className="acl-export-off">
      <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled aria-describedby="acl-export-why">
        Export CSV
      </button>
      <span id="acl-export-why" className="st-help">
        The export holds one kind of change at a time. Clear the {filters.group ? groupLabel(filters.group) : "change"} filter to export.
      </span>
    </span>
  );
}

export interface ActivityViewProps {
  /** The CSV export route; the filters are appended as its query. */
  exportPath: string;
  /** Where "Export CSV" goes: in the filter row (the organization's log), or left to the page's header (`header`). */
  exportIn?: "toolbar" | "header";
  /** `/project/<project>/access/activity` or `/org/<org>/audit`. */
  pathname: string;
  params: SearchParams;
  filters: Filters;
  people: PersonOption[];
  /**
   * The organization's audit log (#813): its projects, offered as the Project filter and shown on
   * each row. Absent on a project's own log.
   */
  projects?: ProjectOption[];
  groups: readonly (typeof AUDIT_GROUPS)[number][];
  /** Each action's display name. */
  labels: Record<string, string>;
  events: AuditEvent[];
  /** The next page's cursor; null on the oldest page. */
  next: string | null;
  /** How many days events are kept (0: forever); null when unknown. */
  retentionDays: number | null;
  /** Whether the CSV export can hold the current filter (one action filter at most). */
  exportable: boolean;
  now: number;
}

/**
 * The populated or empty log: the filter row, the feed grouped by day, paging and the retention
 * line. One component for a project's Activity tab and the organization's audit log, which adds
 * `projects`.
 */
export function ActivityView(p: ActivityViewProps) {
  const pages = trailHrefs(p.pathname, p.params, p.next);
  const filtered = hasFilters(p.filters);
  const org = p.projects !== undefined;
  return (
    <>
      <div className="acl-bar">
        <ActivityFilters pathname={p.pathname} params={p.params} filters={p.filters} people={p.people} projects={p.projects} groups={p.groups} />
        {(p.exportIn ?? "toolbar") === "toolbar" ? <ActivityExport exportPath={p.exportPath} filters={p.filters} exportable={p.exportable} /> : null}
      </div>
      <SettingsCard>
        {p.events.length === 0 ? (
          pages.page > 1 ? (
            <SettingsEmpty
              title="No older activity"
              action={
                <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={pages.newestHref}>
                  Back to the newest
                </Link>
              }
            />
          ) : filtered ? (
            <SettingsEmpty
              title="No matching changes"
              action={
                <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={p.pathname} scroll={false}>
                  Clear filters
                </Link>
              }
            >
              Nothing changed with these filters. Try another {org ? "project, person" : "person"} or a longer range.
            </SettingsEmpty>
          ) : (
            <SettingsEmpty title="No activity yet">
              {org
                ? "When someone invites a member, grants access, creates or rotates a key, or changes a setting in this organization, it shows up here."
                : "When someone grants access, creates or rotates a key, or changes a setting on this project, it shows up here."}
            </SettingsEmpty>
          )
        ) : (
          <ActivityFeed events={p.events} labels={p.labels} now={p.now} scope={org ? "org" : "project"} />
        )}
      </SettingsCard>
      <Pagination mode="cursor" newerHref={pages.newerHref} olderHref={pages.olderHref} label="Activity pages" />
      {p.retentionDays !== null ? <Footnote>{retentionText(p.retentionDays)}</Footnote> : null}
    </>
  );
}
