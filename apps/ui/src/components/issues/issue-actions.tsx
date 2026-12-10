"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setIssueStatus, setServerCaused } from "@/app/project/[project]/errors/actions";
import type { IssueSummary } from "@/lib/identity";
import { issueActions, serverCausedActions } from "@/lib/issues";
import { useCan } from "@/lib/permissions";

type Actionable = Pick<IssueSummary, "id" | "title" | "status" | "source" | "status_code" | "server_caused" | "app_id" | "fingerprint">;

/**
 * Resolve, Archive, Unresolve and Unarchive for people with `incidents.respond`; nothing for everyone
 * else. A 4xx response Issue also offers Confirm and Reject server-caused.
 */
export function IssueActions({ project, issue }: { project: string; issue: Actionable }) {
  const respond = useCan("incidents.respond").allowed;
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  if (!respond) return null;
  const run = (act: () => ReturnType<typeof setIssueStatus>) => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await act();
      if (!result.ok) return setError(result.error);
      router.refresh();
    });
  };
  const buttons = [
    ...issueActions(issue.status).map((a) => ({ key: a.to + a.label, label: a.label, act: () => setIssueStatus(project, issue.id, a.to) })),
    ...serverCausedActions(issue).map((a) => ({ key: a.to, label: a.label, act: () => setServerCaused(project, issue.app_id, issue.fingerprint, a.to) })),
  ];
  return (
    <div className="is-actions">
      {buttons.map((b) => (
        <button key={b.key} type="button" className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending} onClick={() => run(b.act)} aria-label={`${b.label} ${issue.title}`}>
          {b.label}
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
