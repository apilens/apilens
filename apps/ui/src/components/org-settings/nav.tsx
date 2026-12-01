import type { ReactNode } from "react";
import type { OrgRole } from "@/lib/identity";
import type { OrgSettingsSection } from "@/lib/org-settings";
import { PageHeader } from "../page-header";
import "./org-settings.css";

/**
 * An organization settings page (#347, #1051): the section's name as the H1, then `children`.
 * "Organization settings" is not repeated here: the section menu's header already says it. The
 * section menu (General, SSO, Audit log) comes from `app/org/[org]/(settings)/layout.tsx`.
 * `measure` makes it a narrow page (forms); without it the page fills the content pane (the
 * audit log's table). `org`, `role` and `current` are kept for callers; the menu reads them now.
 */
export function OrgSettingsFrame({
  title,
  measure = false,
  className,
  children,
}: {
  org: string;
  role: OrgRole;
  current: OrgSettingsSection["slug"];
  title: string;
  measure?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={["page os", measure ? "page--narrow" : "", className].filter(Boolean).join(" ")}>
      <PageHeader title={title} />
      {children}
    </div>
  );
}
