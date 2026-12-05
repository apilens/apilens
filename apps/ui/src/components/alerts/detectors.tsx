"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ReactNode } from "react";
import {
  addDetectorExclusion,
  addMute,
  liftMute,
  removeDetectorExclusion,
  setDetectorAppOverride,
  setDetectorEnabled,
  setDetectorSensitivity,
} from "@/app/project/[project]/settings/detector-actions";
import { DETECTORS_LOAD_FAILED, DETECTORS_READ_ONLY } from "@/lib/alerts";
import { PROJECT_SETTINGS } from "@/lib/data";
import type { DetectorExclusion, DetectorList, DetectorSetting, LearningApp, Mute, Sensitivity } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import { projectHref } from "@/lib/routes";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import "../org-settings/members.css";
import "../org-settings/org-settings.css";
import "./channels.css";
import "./alerts.css";

/** `2026-12-05 10:00 UTC`: fixed so the server and the browser render the same text. */
const learningUntil = (iso: string) => `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;

type Note = { tone: "ok" | "err"; text: string } | null;

type Extras = Pick<DetectorList, "apps" | "exclusions" | "mutes" | "rules">;

const SENSITIVITY_LABEL: Record<Sensitivity, string> = { low: "Low", medium: "Medium", high: "High" };
const DURATIONS = [
  { minutes: 30, label: "30 minutes" },
  { minutes: 60, label: "1 hour" },
  { minutes: 240, label: "4 hours" },
  { minutes: 1440, label: "24 hours" },
  { minutes: 10080, label: "7 days" },
];

/** `2026-12-05 10:00 UTC` for an instant. */
const at = (iso: string) => learningUntil(iso);

/**
 * `/project/<project>/settings/detectors`: the built-in Detectors, each with its on/off switch. A
 * Detector is on until a project turns it off; one that is off is not evaluated and raises no
 * Alerts. Detectors judged against a Baseline also have a Sensitivity (Low, Medium or High), and
 * any Detector can be overridden per app. Exclusions keep an app, an endpoint or a status code out
 * of a Detector; Mutes silence a Detector or an Alert rule for a while (an Incident opened meanwhile
 * is recorded but sends nothing). Project admins (`alerts.manage`) change all of it; everyone else
 * sees it read-only. `detectors` is null when the API could not answer. Apps in their Learning
 * period (their first 24 hours of traffic) are listed with when it ends: Detectors judged against a
 * Baseline wait for it.
 */
export function DetectorsSettings({
  project,
  detectors,
  learning,
  apps = [],
  exclusions = [],
  mutes = [],
  rules = [],
}: { project: string; detectors: DetectorSetting[] | null; learning: LearningApp[] } & {
  apps?: { id: string; name: string }[];
  exclusions?: DetectorExclusion[];
  mutes?: Mute[];
  rules?: { id: string; name: string }[];
}) {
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
            <p>
              {detectors.filter((d) => d.enabled).length} of {detectors.length === 1 ? "1 Detector" : `${detectors.length} Detectors`} on.
            </p>
          </div>
          <ul className="al-channels" aria-label="Detectors">
            {detectors.map((d) => (
              <DetectorRow key={d.key} project={project} detector={d} manage={manage} apps={apps} />
            ))}
          </ul>
          {learning.length > 0 ? (
            <ul className="al-meta" aria-label="Learning period">
              {learning.map((l) => (
                <li key={`${l.app}/${l.environment}`}>
                  {l.app} · {l.environment}: learning until {learningUntil(l.until)}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      )}
      {detectors === null ? null : (
        <>
          <ExclusionsCard project={project} detectors={detectors} apps={apps} exclusions={exclusions} manage={manage} />
          <MutesCard project={project} detectors={detectors} apps={apps} rules={rules} mutes={mutes} manage={manage} />
        </>
      )}
    </div>
  );
}

/** Runs a Server Action, shows its sentence and refreshes the page. */
function useAction() {
  const router = useRouter();
  const [note, setNote] = useState<Note>(null);
  const [pending, start] = useTransition();
  const run = (act: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) => {
    if (pending) return;
    setNote(null);
    start(async () => {
      const result = await act();
      if (!result.ok) return setNote({ tone: "err", text: result.error });
      setNote({ tone: "ok", text: done });
      router.refresh();
    });
  };
  return { note, pending, run };
}

function Note({ note }: { note: Note }) {
  if (!note) return null;
  return (
    <p className={`al-channel__note${note ? ` ${note.tone}` : ""}`} role="status" aria-live="polite">
      {note?.text ?? ""}
    </p>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="al-meta" style={{ display: "grid", gap: 4 }}>
      <span aria-hidden="true">{label}</span>
      {children}
    </div>
  );
}

const describeExclusion = (e: DetectorExclusion) => (e.kind === "app" ? `App ${e.app ?? "removed"}` : e.kind === "endpoint" ? `Endpoint ${e.value}${e.app ? ` in ${e.app}` : ""}` : `Status code ${e.value}${e.app ? ` in ${e.app}` : ""}`);

function ExclusionsCard({ project, detectors, apps, exclusions, manage }: { project: string; detectors: DetectorSetting[]; apps: { id: string; name: string }[]; exclusions: DetectorExclusion[]; manage: boolean }) {
  const { note, pending, run } = useAction();
  const [detector, setDetector] = useState(detectors[0]?.key ?? "error_burn");
  const [kind, setKind] = useState<DetectorExclusion["kind"]>("endpoint");
  const [app, setApp] = useState("");
  const [value, setValue] = useState("");
  const statusKinds = detector === "error_burn" || detector === "client_error_burst";
  const endpointKinds = statusKinds || detector === "latency_regression";
  const nameOf = (key: string) => detectors.find((d) => d.key === key)?.name ?? key;
  return (
    <section className="os-card" aria-labelledby="al-exclusions-h">
      <div className="os-card__head">
        <h2 id="al-exclusions-h">Exclusions</h2>
        <p>An excluded app, endpoint or status code never counts toward that Detector, including the app-level view.</p>
      </div>
      <ul className="al-channels" aria-label="Exclusions">
        {exclusions.length === 0 ? <li className="al-meta">No Exclusions.</li> : null}
        {exclusions.map((e) => (
          <li className="al-channel" key={e.id}>
            <div className="al-channel__who">
              <span className="al-name">{nameOf(e.detector)}</span>
              <span className="al-meta">{describeExclusion(e)}</span>
            </div>
            {manage ? (
              <div className="al-channel__actions">
                <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending} aria-label={`Remove Exclusion ${describeExclusion(e)} from ${nameOf(e.detector)}`} onClick={() => run(() => removeDetectorExclusion(project, e.id), "Exclusion removed.")}>
                  Remove
                </button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {manage ? (
        <form
          className="al-channel"
          aria-label="Add an Exclusion"
          onSubmit={(ev) => {
            ev.preventDefault();
            run(() => addDetectorExclusion(project, detector, kind, app, value), "Exclusion added.");
          }}
        >
          <Field label="Detector">
            <select className="om-select" aria-label="Detector to exclude from" value={detector} onChange={(e) => {
              setDetector(e.target.value as typeof detector);
              if (!["error_burn", "client_error_burst", "latency_regression"].includes(e.target.value) || (e.target.value === "latency_regression" && kind === "status_code")) setKind("app");
            }}>
              {detectors.map((d) => (
                <option key={d.key} value={d.key}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Exclude">
            <select className="om-select" aria-label="Exclude" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="app">An app</option>
              {endpointKinds ? <option value="endpoint">An endpoint</option> : null}
              {statusKinds ? <option value="status_code">A status code</option> : null}
            </select>
          </Field>
          <Field label={kind === "app" ? "App" : "In app"}>
            <select className="om-select" aria-label={kind === "app" ? "App to exclude" : "Exclude in app"} value={app} onChange={(e) => setApp(e.target.value)}>
              {kind === "app" ? null : <option value="">Any app</option>}
              {kind === "app" && app === "" ? <option value="">Choose an app</option> : null}
              {apps.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </Field>
          {kind === "app" ? null : (
            <Field label={kind === "endpoint" ? "Endpoint" : "Status code"}>
              <div className="ob-in">
                <input aria-label={kind === "endpoint" ? "Endpoint to exclude" : "Status code to exclude"} value={value} placeholder={kind === "endpoint" ? "GET /orders/{id}" : "503"} autoComplete="off" onChange={(e) => setValue(e.target.value)} />
              </div>
            </Field>
          )}
          <button type="submit" className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending || (kind === "app" ? app === "" : value.trim() === "")}>
            Add Exclusion
          </button>
          <Note note={note} />
        </form>
      ) : null}
    </section>
  );
}

const describeMute = (m: Mute, target: string) => `${target}${m.app ? ` · ${m.app}` : ""}${m.endpoint ? ` · ${m.endpoint}` : ""}`;

function MutesCard({ project, detectors, apps, rules, mutes, manage }: { project: string; detectors: DetectorSetting[]; apps: { id: string; name: string }[]; rules: { id: string; name: string }[]; mutes: Mute[]; manage: boolean }) {
  const { note, pending, run } = useAction();
  const [target, setTarget] = useState(`detector:${detectors[0]?.key ?? "error_burn"}`);
  const [app, setApp] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const isDetector = target.startsWith("detector:");
  const targetName = (m: Mute) => (m.detector ? (detectors.find((d) => d.key === m.detector)?.name ?? m.detector) : `Rule ${rules.find((r) => r.id === m.rule_id)?.name ?? "deleted"}`);
  return (
    <section className="os-card" aria-labelledby="al-mutes-h">
      <div className="os-card__head">
        <h2 id="al-mutes-h">Mutes</h2>
        <p>A Mute silences a Detector or an Alert rule for a while. An Incident that opens meanwhile is still recorded, labelled muted, and sends no notification.</p>
      </div>
      <ul className="al-channels" aria-label="Mutes">
        {mutes.length === 0 ? <li className="al-meta">No Mutes.</li> : null}
        {mutes.map((m) => (
          <li className="al-channel" key={m.id}>
            <div className="al-channel__who">
              <span className="al-name">{describeMute(m, targetName(m))}</span>
              <span className="al-meta">
                {m.active ? "Active until" : `From ${at(m.starts_at)} until`} {at(m.ends_at)}
              </span>
            </div>
            {manage ? (
              <div className="al-channel__actions">
                <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending} aria-label={`Lift the Mute on ${describeMute(m, targetName(m))}`} onClick={() => run(() => liftMute(project, m.id), "Mute lifted.")}>
                  Lift
                </button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {manage ? (
        <form
          className="al-channel"
          aria-label="Add a Mute"
          onSubmit={(ev) => {
            ev.preventDefault();
            run(() => addMute(project, target, isDetector ? app : "", isDetector ? endpoint : "", minutes, from, until), "Muted.");
          }}
        >
          <Field label="Mute">
            <select className="om-select" aria-label="Detector or rule to mute" value={target} onChange={(e) => setTarget(e.target.value)}>
              <optgroup label="Detectors">
                {detectors.map((d) => (
                  <option key={d.key} value={`detector:${d.key}`}>
                    {d.name}
                  </option>
                ))}
              </optgroup>
              {rules.length > 0 ? (
                <optgroup label="Alert rules">
                  {rules.map((r) => (
                    <option key={r.id} value={`rule:${r.id}`}>
                      {r.name}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </select>
          </Field>
          {isDetector ? (
            <>
              <Field label="Only app">
                <select className="om-select" aria-label="Mute only app" value={app} onChange={(e) => setApp(e.target.value)}>
                  <option value="">Any app</option>
                  {apps.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Only endpoint">
                <div className="ob-in">
                  <input aria-label="Mute only endpoint" value={endpoint} placeholder="GET /orders/{id}" autoComplete="off" onChange={(e) => setEndpoint(e.target.value)} />
                </div>
              </Field>
            </>
          ) : null}
          <Field label="For">
            <select className="om-select" aria-label="Mute for" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
              {DURATIONS.map((d) => (
                <option key={d.minutes} value={d.minutes}>
                  {d.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Or from (maintenance window)">
            <div className="ob-in">
              <input type="datetime-local" aria-label="Maintenance window from" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
          </Field>
          <Field label="Until">
            <div className="ob-in">
              <input type="datetime-local" aria-label="Maintenance window until" value={until} onChange={(e) => setUntil(e.target.value)} />
            </div>
          </Field>
          <button type="submit" className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending}>
            Add Mute
          </button>
          <Note note={note} />
        </form>
      ) : null}
    </section>
  );
}

function DetectorRow({ project, detector: d, manage, apps }: { project: string; detector: DetectorSetting; manage: boolean; apps: { id: string; name: string }[] }) {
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
    <li className="al-channel al-detector">
      <div className="al-channel__who">
        <span className="al-name">
          {d.name} <span className="al-type">Detector</span>
        </span>
        <span className="al-meta">{d.description}</span>
        <span className="al-meta">
          Notifies every notification channel{(d.apps ?? []).length > 0 ? ` · overridden for ${(d.apps ?? []).length === 1 ? "1 app" : `${(d.apps ?? []).length} apps`}` : ""}.
        </span>
      </div>
      <span className={`ah-badge ${d.enabled ? "ah-badge--ok" : "al-badge--none"}`}>{d.enabled ? "On" : "Off"}</span>
      {d.has_sensitivity ? (
        manage ? (
          <span className="al-meta">
            Sensitivity
            <select
              className="om-select"
              aria-label={`Sensitivity of ${d.name}`}
              value={d.sensitivity ?? "medium"}
              disabled={pending}
              onChange={(e) => {
                const level = e.target.value;
                setNote(null);
                start(async () => {
                  const result = await setDetectorSensitivity(project, d.key, level);
                  if (!result.ok) return setNote({ tone: "err", text: result.error });
                  setNote({ tone: "ok", text: `${d.name} sensitivity is ${level}.` });
                  router.refresh();
                });
              }}
            >
              {(Object.keys(SENSITIVITY_LABEL) as Sensitivity[]).map((s) => (
                <option key={s} value={s}>
                  {SENSITIVITY_LABEL[s]}
                </option>
              ))}
            </select>
          </span>
        ) : (
          <span className="al-meta">Sensitivity: {SENSITIVITY_LABEL[d.sensitivity ?? "medium"]}</span>
        )
      ) : null}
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
      <AppOverrides project={project} detector={d} manage={manage} apps={apps} />
    </li>
  );
}

function AppOverrides({ project, detector: d, manage, apps }: { project: string; detector: DetectorSetting; manage: boolean; apps: { id: string; name: string }[] }) {
  const { note, pending, run } = useAction();
  const [app, setApp] = useState("");
  const [enabled, setEnabled] = useState("follow");
  const [level, setLevel] = useState("follow");
  const overrides = d.apps ?? [];
  if (!manage && overrides.length === 0) return null;
  const state = (v: boolean | null) => (v === null ? "follows the project" : v ? "on" : "off");
  return (
    <div className="al-overrides">
      {overrides.length > 0 ? (
      <ul aria-label={`App overrides of ${d.name}`}>
        {overrides.map((o) => (
          <li key={o.app_id}>
            {o.app}: {state(o.enabled)}
            {d.has_sensitivity ? `, sensitivity ${o.sensitivity ?? "follows the project"}` : ""}
            {manage ? (
              <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending} aria-label={`Remove the ${o.app} override of ${d.name}`} onClick={() => run(() => setDetectorAppOverride(project, d.key, o.app_id, "follow", "follow"), "Override removed.")}>
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      ) : null}
      {manage ? (
        <form
          className="al-override-form"
          aria-label={`Override ${d.name} for an app`}
          onSubmit={(ev) => {
            ev.preventDefault();
            run(() => setDetectorAppOverride(project, d.key, app, enabled, level), "Override saved.");
          }}
        >
          <Field label="Override for app">
            <select className="om-select" aria-label={`App to override for ${d.name}`} value={app} onChange={(e) => setApp(e.target.value)}>
              <option value="">Choose an app</option>
              {apps.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Detector">
            <select className="om-select" aria-label={`${d.name} for the app`} value={enabled} onChange={(e) => setEnabled(e.target.value)}>
              <option value="follow">Follow the project</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          </Field>
          {d.has_sensitivity ? (
            <Field label="Sensitivity">
              <select className="om-select" aria-label={`Sensitivity of ${d.name} for the app`} value={level} onChange={(e) => setLevel(e.target.value)}>
                <option value="follow">Follow the project</option>
                {(Object.keys(SENSITIVITY_LABEL) as Sensitivity[]).map((s) => (
                  <option key={s} value={s}>
                    {SENSITIVITY_LABEL[s]}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <button type="submit" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending || app === ""}>
            Save override
          </button>
          <Note note={note} />
        </form>
      ) : null}
    </div>
  );
}
