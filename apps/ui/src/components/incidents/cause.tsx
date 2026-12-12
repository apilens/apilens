"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setIncidentCause } from "@/app/project/[project]/incidents/[ref]/actions";
import { formatPercent } from "@/lib/format";
import type { IncidentCause, IncidentIssue } from "@/lib/identity";
import { DEFAULT_ISSUE_RANGE, issueHref } from "@/lib/issues";
import { useCan } from "@/lib/permissions";
import "./incidents.css";

const issueLink = (project: string, issue: IncidentIssue) => issueHref(project, issue.id, { range: DEFAULT_ISSUE_RANGE, env: "" });

function IssueName({ project, issue }: { project: string; issue: IncidentIssue }) {
  return (
    <Link className="inc-link" href={issueLink(project, issue)}>
      {issue.title}
    </Link>
  );
}

/** What kind of Issue it is and how much of the failures it is behind, on one quiet line. */
function issueMeta(issue: IncidentIssue, share: string): string {
  const named = issue.status_code !== null && issue.title.startsWith(String(issue.status_code));
  const kind = issue.source === "response" ? (issue.status_code && !named ? `${issue.status_code} response` : "Error response") : "Exception";
  return [kind, share].filter(Boolean).join(" · ");
}

/**
 * The Issue that explains an Incident (its Cause) and the Issues that contributed to it (Related
 * issues), each with its share of the failures. People with `incidents.respond` can make a Related
 * issue the Cause; a Cause they chose is never replaced by the automatic one. The API checks every
 * request; this only hides what the user can't do.
 */
export function IncidentCauseSection({ project, incidentRef, cause, related }: { project: string; incidentRef: number; cause: IncidentCause | null; related: IncidentIssue[] | null }) {
  const allowed = useCan("incidents.respond").allowed;
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const relatedIssues = related ?? [];
  if (!cause && relatedIssues.length === 0) return null;

  const choose = (issue: IncidentIssue) => {
    if (pending) return;
    setError("");
    start(async () => {
      const result = await setIncidentCause(project, incidentRef, issue.id);
      if (!result.ok) return setError(result.error);
      router.refresh();
    });
  };

  return (
    <section id="cause" className="inc-cause" aria-label="Cause">
      <h2>Cause</h2>
      {cause ? (
        <div className="inc-cause__card" role="group" aria-label="Cause card">
          <strong>
            <IssueName project={project} issue={cause} />
          </strong>
          <span className="inc-actor">{issueMeta(cause, cause.edited ? "chosen by a person" : cause.share === null ? "" : `behind ${formatPercent(cause.share, { digits: 0 })} of the failures`)}</span>
        </div>
      ) : (
        <p className="inc-note">No single Issue is behind half of the failures.</p>
      )}
      {relatedIssues.length > 0 ? (
        <>
          <h3>Also involved</h3>
          <ul className="inc-cause__related" aria-label="Related issues">
            {relatedIssues.map((issue) => (
              <li key={issue.id}>
                <IssueName project={project} issue={issue} />
                <span className="inc-actor">{issueMeta(issue, issue.share === null ? "" : `${formatPercent(issue.share, { digits: 0 })} of the failures`)}</span>
                {allowed ? (
                  <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => choose(issue)} disabled={pending} aria-label={`Make ${issue.title} the cause`}>
                    Make cause
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className="os-status err" role="status" aria-live="polite">
        {error}
      </p>
    </section>
  );
}
