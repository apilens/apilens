"use client";

import { useId, useState, useTransition } from "react";
import { saveReleaseOrdering } from "@/app/project/[project]/settings/releases-actions";
import { PROJECT_SETTINGS } from "@/lib/data";
import type { ProjectDetail, ReleaseOrdering } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import { ORDERING_CHOICES, releaseActionYaml } from "@/lib/releases";
import { CodeBlock } from "../code-block";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import "../org-settings/org-settings.css";
import "../security/security.css";
import "./releases-settings.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/**
 * `/project/<project>/settings/releases` (ADR 0026, Figma RL9): the release order, saved as soon as
 * it is picked (holders of `project.update`; others read it), and the GitHub Actions step that
 * sends a release with its commits from CI.
 */
export function ReleasesSettings({ project, projectName, loaded, appName }: { project: string; projectName: string; loaded: ProjectDetail | null; appName: string }) {
  const manage = useCan("project.update").allowed;
  return (
    <div className="page page--measure os rls">
      <PageHeader title={PROJECT_SETTINGS.label} lead={PROJECT_SETTINGS.lead} section="Releases" className="os-head" projectName={projectName} />
      {loaded === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s release settings. Reload the page to try again.
        </p>
      ) : (
        <>
          {manage ? null : (
            <p className="os-note">
              <ObIcon name="lock" />
              <span>You can see these settings. Only project admins and editors can change them.</span>
            </p>
          )}
          <OrderCard project={project} initial={loaded.release_ordering ?? "time"} manage={manage} />
        </>
      )}
      <section className="os-card" aria-labelledby="rls-ci">
        <div className="os-card__head">
          <h2 id="rls-ci">Send commits from CI</h2>
          <p>
            Add this step after your deploy. It sends the release, the commits since the last release and the files each one changed. The SDK still creates the
            release on its own; this only adds commits, a link and the exact deploy time.
          </p>
        </div>
        <div className="os-card__body">
          <CodeBlock snippet={{ id: "release-action", title: ".github/workflows/deploy.yml", code: releaseActionYaml(appName, "production") }} />
          <p className="rls-note">fetch-depth: 0 lets the step read the commit range. Not on GitHub? POST /v1/releases does the same.</p>
        </div>
      </section>
    </div>
  );
}

function OrderCard({ project, initial, manage }: { project: string; initial: ReleaseOrdering; manage: boolean }) {
  const id = useId();
  const [saved, setSaved] = useState<ReleaseOrdering>(initial);
  const [picked, setPicked] = useState<ReleaseOrdering>(initial);
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();
  const pick = (next: ReleaseOrdering) => {
    if (!manage || next === picked) return;
    setPicked(next);
    setStatus(null);
    start(async () => {
      const result = await saveReleaseOrdering(project, next);
      if (result.ok) {
        setSaved(result.ordering);
        setPicked(result.ordering);
        setStatus({ tone: "ok", text: "Release order saved." });
      } else {
        setPicked(saved);
        setStatus({ tone: "err", text: result.error });
      }
    });
  };
  return (
    <section className="os-card" aria-labelledby={`${id}-h`}>
      <div className="os-card__head">
        <h2 id={`${id}-h`}>Release order</h2>
        <p>Decides which release is “next” when you resolve an issue in the next release, and when an issue counts as regressed.</p>
      </div>
      <div className="os-card__body">
        <fieldset className="rls-choices" disabled={!manage || pending} aria-labelledby={`${id}-h`}>
          {ORDERING_CHOICES.map((c) => (
            <label key={c.id} className="rls-choice">
              <input type="radio" name={`${id}-order`} value={c.id} checked={picked === c.id} aria-describedby={`${id}-${c.id}`} onChange={() => pick(c.id)} />
              <span>
                <b>{c.label}</b>
                <small id={`${id}-${c.id}`}>{c.help}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <p className={`rls-status${status?.tone === "err" ? " is-err" : ""}`} role="status" aria-live="polite">
          {pending ? "Saving…" : (status?.text ?? "")}
        </p>
      </div>
    </section>
  );
}
