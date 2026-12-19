"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { assignIncident } from "@/app/project/[project]/incidents/[ref]/actions";
import { useCan } from "@/lib/permissions";

/**
 * One click to give an unassigned Incident to the member who wrote its suspect commit, the person
 * most likely to know the fix. Shown only to people who can respond.
 */
export function SuggestedOwner({ project, incidentRef, member, sha }: { project: string; incidentRef: number; member: { user_id: string; name: string }; sha: string }) {
  const router = useRouter();
  const allowed = useCan("incidents.respond").allowed;
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  if (!allowed) return null;
  const assign = () =>
    start(async () => {
      const result = await assignIncident(project, incidentRef, member.user_id);
      if (!result.ok) return setError(result.error);
      router.refresh();
    });
  return (
    <p className="inc-suggest">
      <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={assign} disabled={pending}>
        Assign {member.name}
      </button>
      <span className="inc-note">
        who wrote the suspect commit <code>{sha.slice(0, 7)}</code>
      </span>
      {error ? (
        <span className="os-status err" role="status">
          {error}
        </span>
      ) : null}
    </p>
  );
}
