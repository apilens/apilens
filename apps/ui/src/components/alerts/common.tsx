import type { ReactNode } from "react";
import { STATUS_LABEL, statusTone } from "@/lib/alerts";
import type { AlertStatus } from "@/lib/identity";
import { StreamHead } from "../stream/stream";
import "../org-settings/org-settings.css";
import "./alerts.css";

/** The Incidents section's one-line description. */
export const INCIDENTS_LEAD = "Alert rules that breached their threshold, and the rules that watch for them.";

/**
 * The title band of the Alert rules pages, edge to edge like the lists: the page's own title
 * (`section`: Alert rules, a rule, or the new rule) and its lead. `children` sit in the actions slot.
 */
export function AlertsHeader({ section, lead, children }: { section: string; lead?: string; children?: ReactNode }) {
  return <StreamHead title={section} lead={lead ?? INCIDENTS_LEAD} actions={children ? <div className="al-head-actions">{children}</div> : undefined} />;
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
