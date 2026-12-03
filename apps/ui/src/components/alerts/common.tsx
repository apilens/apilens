import type { ReactNode } from "react";
import { STATUS_LABEL, statusTone } from "@/lib/alerts";
import type { AlertStatus } from "@/lib/identity";
import { PageHeader } from "../page-header";
import "../org-settings/org-settings.css";
import "./alerts.css";

/** The Incidents section's one-line description. */
export const INCIDENTS_LEAD = "Alert rules that breached their threshold, and the rules that watch for them.";

/**
 * The title row of the Alert rules pages: the section's title, Incidents, with the page under it
 * (`section`: Alert rules, a rule, or the new rule). `children` sit in the actions slot.
 */
export function AlertsHeader({ section, lead, children }: { section: string; lead?: string; children?: ReactNode }) {
  return <PageHeader title="Incidents" section={section} lead={lead ?? INCIDENTS_LEAD} actions={children} />;
}

/** A rule's state as a chip: Triggered (error), Pending (warn), Resolving (ok), OK (muted). */
export function StatusBadge({ status, label }: { status: AlertStatus; label?: string }) {
  const tone = statusTone(status);
  return (
    <span className={`ah-badge ${tone === "none" ? "al-badge--none" : `ah-badge--${tone}`}`} data-status={status}>
      {label ?? STATUS_LABEL[status]}
    </span>
  );
}
