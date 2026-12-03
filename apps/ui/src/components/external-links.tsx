"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useId, useState, useTransition } from "react";
import { addExternalLink, type LinkResult, type LinkTarget, removeExternalLink } from "@/app/project/[project]/links-actions";
import type { ExternalLink } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import "./incidents/incidents.css";
import "./org-settings/org-settings.css";

/**
 * The URLs people pasted onto an Incident or an Issue: a GitHub issue or pull request (shown as
 * owner/repo#number) or any other link. Everyone who can see the page reads them; people with
 * `incidents.respond` also add and remove them. The API checks every request.
 */
export function ExternalLinks({ project, target, links }: { project: string; target: LinkTarget; links: ExternalLink[] | null }) {
  const allowed = useCan("incidents.respond").allowed;
  const router = useRouter();
  const id = useId();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const shown = links ?? [];
  if (!allowed && shown.length === 0) return null;

  const run = (fn: () => Promise<LinkResult>, done?: () => void) => {
    if (pending) return;
    setError("");
    start(async () => {
      const result = await fn();
      if (!result.ok) return setError(result.error);
      done?.();
      router.refresh();
    });
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    run(
      () => addExternalLink(project, target, url, title),
      () => (setUrl(""), setTitle("")),
    );
  };

  return (
    <section aria-label="External links">
      <h2>Links</h2>
      {shown.length > 0 ? (
        <ul className="inc-links">
          {shown.map((l) => (
            <li key={l.id}>
              <a href={l.url} target="_blank" rel="noopener noreferrer">
                {l.title || l.external_id || l.url}
              </a>
              {l.provider === "github" ? <span className="inc-actor">GitHub {l.external_id}</span> : null}
              {allowed ? (
                <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" disabled={pending} onClick={() => run(() => removeExternalLink(project, target, l.id))} aria-label={`Remove link ${l.title || l.external_id || l.url}`}>
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p>No links yet.</p>
      )}
      {allowed ? (
        <form className="inc-respond__row" onSubmit={add} aria-label="Add a link">
          <label className="ob-l" htmlFor={`${id}-url`}>
            Link URL
          </label>
          <div className="ob-in">
            <input id={`${id}-url`} type="url" value={url} maxLength={2048} disabled={pending} placeholder="https://github.com/org/repo/issues/1" onChange={(e) => setUrl(e.target.value)} autoComplete="off" />
          </div>
          <label className="ob-l" htmlFor={`${id}-title`}>
            Link title
          </label>
          <div className="ob-in">
            <input id={`${id}-title`} value={title} maxLength={200} disabled={pending} placeholder="Optional title" onChange={(e) => setTitle(e.target.value)} autoComplete="off" />
          </div>
          <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending || !url.trim()}>
            Add link
          </button>
        </form>
      ) : null}
      <p className="os-status err" role="status" aria-live="polite">
        {error}
      </p>
    </section>
  );
}
