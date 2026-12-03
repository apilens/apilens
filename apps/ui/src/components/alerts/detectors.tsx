"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setDetectorEnabled } from "@/app/project/[project]/settings/detector-actions";
import { DETECTORS_LOAD_FAILED, DETECTORS_READ_ONLY } from "@/lib/alerts";
import { PROJECT_SETTINGS } from "@/lib/data";
import type { DetectorSetting } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import { projectHref } from "@/lib/routes";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import "../org-settings/members.css";
import "../org-settings/org-settings.css";
import "./channels.css";

type Note = { tone: "ok" | "err"; text: string } | null;

/**
 * `/project/<project>/settings/detectors`: the built-in Detectors, each with its on/off switch. A
 * Detector is on until a project turns it off; one that is off is not evaluated and raises no
 * Alerts. Project admins (`alerts.manage`) change the switch; everyone else sees the list.
 * `detectors` is null when the API could not answer.
 */
export function DetectorsSettings({ project, detectors }: { project: string; detectors: DetectorSetting[] | null }) {
  const manage = useCan("alerts.manage").allowed;
  return (
    <div className="page page--measure os al-form">
      <PageHeader title={PROJECT_SETTINGS.label} lead={PROJECT_SETTINGS.lead} section="Detectors" className="os-head">
        <p className="al-lead">Built-in checks that watch your traffic and open an Incident when something breaks. Each one notifies all of the project’s notification channels.</p>
      </PageHeader>

      {manage ? null : (
        <p className="os-note">
          <ObIcon name="lock" />
          <span>{DETECTORS_READ_ONLY}</span>
        </p>
      )}

      {detectors === null ? (
        <div className="al-notice al-notice--error" role="alert">
          <ObIcon name="info" />
          <p>
            {DETECTORS_LOAD_FAILED}{" "}
            <a className="cp-link" href={projectHref(project, "settings", "detectors")}>
              Try again
            </a>
          </p>
        </div>
      ) : (
        <section className="os-card" aria-labelledby="al-detectors-h">
          <div className="os-card__head">
            <h2 id="al-detectors-h">Detectors</h2>
            <p>{detectors.length === 1 ? "1 Detector." : `${detectors.length} Detectors.`}</p>
          </div>
          <ul className="al-channels" aria-label="Detectors">
            {detectors.map((d) => (
              <DetectorRow key={d.key} project={project} detector={d} manage={manage} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function DetectorRow({ project, detector: d, manage }: { project: string; detector: DetectorSetting; manage: boolean }) {
  const router = useRouter();
  const [note, setNote] = useState<Note>(null);
  const [pending, start] = useTransition();

  const toggle = () => {
    if (pending) return;
    setNote(null);
    start(async () => {
      const result = await setDetectorEnabled(project, d.key, !d.enabled);
      if (!result.ok) return setNote({ tone: "err", text: result.error });
      setNote({ tone: "ok", text: d.enabled ? `${d.name} is off.` : `${d.name} is on.` });
      router.refresh();
    });
  };

  return (
    <li className="al-channel">
      <div className="al-channel__who">
        <span className="al-name">{d.name}</span>
        <span className="al-meta">{d.description}</span>
      </div>
      <span className="al-meta">{d.enabled ? "On" : "Off"}</span>
      {manage ? (
        <div className="al-channel__actions">
          <button
            type="button"
            className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`}
            disabled={pending}
            onClick={toggle}
            aria-label={d.enabled ? `Turn off ${d.name}` : `Turn on ${d.name}`}
          >
            {d.enabled ? "Turn off" : "Turn on"}
          </button>
        </div>
      ) : null}
      <p className={`al-channel__note${note ? ` ${note.tone}` : ""}`} role="status" aria-live="polite">
        {note?.text ?? ""}
      </p>
    </li>
  );
}
