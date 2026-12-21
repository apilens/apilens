import { incidentsHref } from "@/lib/alerts";
import { formatCount } from "@/lib/consumers";
import type { IncidentListItem, IncidentState } from "@/lib/identity";
import { INCIDENT_VIEW_LABEL as VIEW_LABEL, INCIDENT_VIEW_STATES as VIEW_STATES, type IncidentView } from "@/lib/incidents";
import { StreamChoice, StreamHead } from "../stream/stream";
import { ErrorState } from "../states";
import { IncidentTriage } from "./incident-triage";
import "./incidents.css";

export { incidentView } from "@/lib/incidents";

const EMPTY: Record<IncidentView, string> = {
  unresolved: "Nothing is broken right now. An incident opens when an alert rule or a detector fires, grouping the alerts that fire together.",
  acknowledged: "No one is working an incident right now.",
  resolved: "No incident has recovered yet. A resolved incident reopens if the same cause comes back within 30 minutes.",
  all: "No incidents yet. One opens when an alert rule or a detector fires.",
};

/** The order the groups read in: what needs someone first. */
const GROUPS: readonly IncidentState[] = ["open", "acknowledged", "resolved"];
const GROUP_LABEL: Record<IncidentState, string> = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };

/** The page's first line on the Unresolved view: how many are open or acknowledged, and how many have no one on them. */
function lead(rows: readonly IncidentListItem[]): string | undefined {
  if (rows.length === 0) return undefined;
  const open = rows.filter((i) => i.state === "open").length;
  const nobody = rows.filter((i) => !i.assignee).length;
  const counts = [open ? `${formatCount(open)} open` : "", rows.length - open ? `${formatCount(rows.length - open)} acknowledged` : ""].filter(Boolean).join(", ");
  const owners = nobody === 0 ? "each has an owner" : nobody === rows.length ? (nobody === 1 ? "no one is on it" : "no one is on any of them") : `${formatCount(nobody)} with no one on ${nobody === 1 ? "it" : "them"}`;
  return `${counts}; ${owners}.`;
}

function listHref(project: string, view: IncidentView, env: string) {
  const q = new URLSearchParams();
  if (view !== "unresolved") q.set("view", view);
  if (env) q.set("env", env);
  const s = q.toString();
  return `${incidentsHref(project)}${s ? `?${s}` : ""}`;
}

/**
 * `/project/<project>/incidents`: the project's Incidents as a triage queue. The view (Unresolved,
 * Acknowledged, Resolved, All) is picked in the section menu and titles the page. Rows are grouped
 * by state, what needs someone first; each carries the decision (severity, where, how bad at its
 * peak, who it hit, how long, who has it) and on a wide screen the selected one shows beside the
 * list with its actions. `incidents` is null when the API could not answer; it holds every state,
 * and the view filters it. `ingestDegraded` shows the notice that APILens itself is rejecting
 * records, so Traffic drop and uptime Alerts are held back. `now` is the load time, so relative
 * times render the same on the server and in the browser.
 */
export function IncidentsView({
  project,
  incidents,
  view = "unresolved",
  env = "",
  environments = [],
  ingestDegraded = false,
  now,
  tz,
}: {
  project: string;
  incidents: IncidentListItem[] | null;
  view?: IncidentView;
  env?: string;
  environments?: readonly string[];
  ingestDegraded?: boolean;
  now: number;
  tz: string;
}) {
  const rows = (incidents ?? []).filter((i) => VIEW_STATES[view].includes(i.state));
  const groups = GROUPS.map((state) => ({ state, label: GROUP_LABEL[state], rows: rows.filter((i) => i.state === state) })).filter((g) => g.rows.length > 0);
  const envChoice =
    environments.length > 0 ? (
      <StreamChoice label="Environment" options={[{ key: "", text: "All", href: listHref(project, view, ""), current: env === "" }, ...environments.map((e) => ({ key: e, text: e, href: listHref(project, view, e), current: e === env }))]} />
    ) : undefined;
  return (
    <div className="page st">
      <StreamHead title={VIEW_LABEL[view]} count={incidents === null ? undefined : rows.length} lead={view === "unresolved" ? lead(rows) : undefined} actions={envChoice} />
      {ingestDegraded && (
        <div className="st-notice" role="status">
          <strong>APILens ingest degraded.</strong> APILens is rejecting or delaying records for this project, so traffic drop and uptime alerts are held back until it recovers.
        </div>
      )}
      {incidents === null ? (
        <div className="st-body">
          <ErrorState text="We couldn’t load incidents just now." href={incidentsHref(project)} />
        </div>
      ) : rows.length === 0 ? (
        <p className="st-empty">{EMPTY[view]}</p>
      ) : (
        <div className="st-wrap">
          <IncidentTriage project={project} groups={groups} showGroups={groups.length > 1 || view === "all"} now={now} tz={tz} />
        </div>
      )}
    </div>
  );
}
