import Link from "next/link";
import { canCreateProject } from "@/lib/project-create";
import { newProjectHref, projectHref } from "@/lib/routes";
import { type ContextOrg, plural, projectRoleLabel } from "@/lib/scope";
import { PageHeader } from "../page-header";
import { DeletedOrgNotice } from "./deleted-org";
import "../org-settings/org-settings.css";
import "./org.css";

/**
 * `/org/<org>` (Supabase's organization home): the organization's projects you can see, one card
 * each with its name, slug, app count and your role; a card opens the project on `view` (your
 * home view). An organization without any shows an empty state that leads to the create page,
 * when the user's role may create one.
 */
export function OrgProjects({ org, view, deleted = null }: { org: ContextOrg; view: string; deleted?: string | null }) {
  const projects = org.projects;
  const canCreate = canCreateProject(org.role);
  return (
    <div className="page os org-page">
      <PageHeader
        title="Projects"
        lead={`The projects in ${org.name} that you can open.`}
        actions={
          canCreate ? (
            <Link className="ah-btn ah-btn--primary ah-btn--sm" href={newProjectHref(org.slug)}>
              New project
            </Link>
          ) : undefined
        }
      />
      {deleted ? <DeletedOrgNotice slug={deleted} /> : null}

      {projects.length === 0 ? (
        <div className="org-empty">
          <p className="org-empty__t">No projects in {org.name} yet</p>
          <p className="org-empty__p">
            {canCreate
              ? "Create your first project to start monitoring an API."
              : "Projects you are given access to in this organization show up here."}
          </p>
          {canCreate ? (
            <p className="org-empty__p">
              <Link className="ah-btn ah-btn--primary" href={newProjectHref(org.slug)}>
                Create your first project
              </Link>
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <p className="org-count">{plural(projects.length, "project")}</p>
          <ul className="org-grid" aria-label={`Projects in ${org.name}`}>
            {projects.map((p) => (
              <li key={p.slug}>
                <Link href={projectHref(p.slug, view)} className="org-card">
                  <span className="st-mark org-card__mark" aria-hidden="true">
                    {p.name.trim()[0]?.toUpperCase() ?? "?"}
                  </span>
                  <span className="org-card__t">
                    <b>{p.name}</b>
                    <code>{p.slug}</code>
                  </span>
                  <span className="org-card__meta">
                    <span>{plural(p.app_count, "app")}</span>
                    <span className="org-badge">{projectRoleLabel(p.role)}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
