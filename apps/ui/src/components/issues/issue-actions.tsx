"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setIssueStatus } from "@/app/project/[project]/errors/actions";
import type { IssueSummary } from "@/lib/identity";
import { issueActions } from "@/lib/issues";
import { useCan } from "@/lib/permissions";

/** Resolve, Ignore, Unresolve and Unignore for people with `incidents.respond`; nothing for everyone else. */
export function IssueActions({ project, issue }: { project: string; issue: Pick<IssueSummary, "id" | "title" | "status"> }) {
  const respond = useCan("incidents.respond").allowed;
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  if (!respond) return null;
  const run = (to: IssueSummary["status"]) => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await setIssueStatus(project, issue.id, to);
      if (!result.ok) return setError(result.error);
      router.refresh();
    });
  };
  return (
    <div className="is-actions">
      {issueActions(issue.status).map((a) => (
        <button key={a.to + a.label} type="button" className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending} onClick={() => run(a.to)} aria-label={`${a.label} ${issue.title}`}>
          {a.label}
        </button>
      ))}
      {error ? (
        <span role="alert" className="is-action-error">
          {error}
        </span>
      ) : null}
    </div>
  );
}
