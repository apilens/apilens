"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setServerCaused } from "@/app/project/[project]/errors/actions";
import type { BreakdownValue } from "@/lib/identity";
import { breakdownServerCausedActions } from "@/lib/incidents";
import { useCan } from "@/lib/permissions";

/** Confirm or reject a response message of a Breakdown as server-caused, for people with `incidents.respond`. */
export function BreakdownServerCaused({ project, value }: { project: string; value: BreakdownValue }) {
  const respond = useCan("incidents.respond").allowed;
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const actions = breakdownServerCausedActions(value);
  if (!respond || actions.length === 0) return null;
  const run = (to: "confirmed" | "rejected") => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await setServerCaused(project, value.app_id, value.fingerprint, to);
      if (!result.ok) return setError(result.error);
      router.refresh();
    });
  };
  return (
    <span className="inc-bd__actions">
      {actions.map((a) => (
        <button key={a.to} type="button" className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending} onClick={() => run(a.to)} aria-label={`${a.label}: ${value.label}`}>
          {a.label}
        </button>
      ))}
      {error ? <span role="alert">{error}</span> : null}
    </span>
  );
}
