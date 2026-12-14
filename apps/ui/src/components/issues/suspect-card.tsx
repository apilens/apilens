"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { dismissSuspect } from "@/app/project/[project]/errors/suspect-actions";
import { formatExact } from "@/lib/passkey-settings";
import { useCan } from "@/lib/permissions";
import { type Suspect, firstLine, frameSource, suspectAuthor, suspectLocation, suspectReason } from "@/lib/suspects";
import "./suspect-card.css";

/**
 * The suspect commit of an Issue (Figma "Release/Suspect commit card"): the commit most likely to
 * have introduced it, the frame it touched, why it is the suspect, and two actions: Open commit
 * (only when the server knows the commit's page) and Not the cause (editors and above), which hides
 * it and lets the server look for the next one.
 */
export function SuspectCard({ project, issueId, suspect, stack, tz = "UTC" }: { project: string; issueId: string; suspect: Suspect; stack?: string; tz?: string }) {
  const respond = useCan("incidents.respond").allowed;
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [pending, start] = useTransition();
  if (hidden) return null;
  const source = frameSource(stack, suspect.path, suspect.line);
  const meta = [suspectAuthor(suspect), suspect.committed_at ? formatExact(suspect.committed_at, tz) : null, suspect.files_changed > 0 ? `${suspect.files_changed} ${suspect.files_changed === 1 ? "file" : "files"} changed` : null]
    .filter(Boolean)
    .join(" · ");
  const dismiss = () => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await dismissSuspect(project, issueId, suspect.sha);
      if (!result.ok) return setError(result.error);
      setHidden(true);
      router.refresh();
    });
  };
  return (
    <section className="isd-card sus" aria-labelledby="sus-title">
      <div className="sus-head">
        <h2 id="sus-title">Suspect commit</h2>
        {suspect.release_version ? <span className="sus-rel">in {suspect.release_version}</span> : null}
      </div>
      <p className="sus-commit">
        <span className="sus-sha">{suspect.short_sha}</span>
        <span className="sus-msg">{firstLine(suspect.message) || "No commit message"}</span>
      </p>
      <p className="sus-meta">{meta}</p>
      <pre className="sus-frame">
        <code>
          {suspectLocation(suspect)}
          {suspect.function ? ` · ${suspect.function}()` : ""}
          {source ? `\n${source}` : ""}
        </code>
      </pre>
      <p className="sus-why">{suspectReason(suspect)}</p>
      <div className="sus-actions">
        {suspect.url ? (
          <a className="ah-btn ah-btn--secondary ah-btn--sm" href={suspect.url} target="_blank" rel="noreferrer noopener">
            Open commit
          </a>
        ) : null}
        {respond ? (
          <button type="button" className={`ah-btn ah-btn--ghost ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending} onClick={dismiss}>
            Not the cause
          </button>
        ) : null}
        {error ? (
          <span role="alert" className="is-action-error">
            {error}
          </span>
        ) : null}
      </div>
    </section>
  );
}
