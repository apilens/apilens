"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { type IncidentPreview, loadIncidentPreview } from "@/app/project/[project]/incidents/actions";
import { respondToIncident } from "@/app/project/[project]/incidents/[ref]/actions";
import { formatSpan, incidentHref } from "@/lib/alerts";
import { formatCount } from "@/lib/consumers";
import { formatAgo } from "@/lib/first-data";
import { formatPercent } from "@/lib/format";
import type { IncidentListItem, IncidentState } from "@/lib/identity";
import { STATE_LABEL, autoResolveAt, incidentDuration, incidentTitle } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { useCan } from "@/lib/permissions";
import { StreamSpark } from "../stream/stream";
import { MinuteStrip } from "./minute-strip";

type Action = "acknowledge" | "resolve";
type Group = { state: IncidentState; label: string; rows: IncidentListItem[] };
type Preview = { ref: number; result: IncidentPreview | null } | null;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, one: string) => `${formatCount(n)} ${one}${n === 1 ? "" : "s"}`;
const can = (i: IncidentListItem, action: Action) => (action === "acknowledge" ? i.state === "open" : i.state !== "resolved");
const clock = (iso: string, tz: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz }).format(new Date(iso));
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
const DIAGNOSIS_STATE = { found: "Found", ruled_out: "Ruled out", not_known: "Not known" } as const;

/**
 * The Incidents as a triage queue. A row carries the decision: severity, title, where, how bad at
 * its peak, who it hit, how long, who has it. Pick rows with their boxes (or `x`) to acknowledge or
 * resolve them together; `j` and `k` move, `a` acknowledges, `e` resolves, Enter opens. On a wide
 * screen the selected Incident shows beside the list, read from the API when it is selected, with
 * its minute strip, Diagnosis and the actions, so an Incident can be worked without leaving.
 */
export function IncidentTriage({ project, groups, showGroups, now, tz }: { project: string; groups: Group[]; showGroups: boolean; now: number; tz: string }) {
  const router = useRouter();
  const canRespond = useCan("incidents.respond").allowed;
  const rows = groups.flatMap((g) => g.rows);
  const [sel, setSel] = useState<number | null>(rows[0]?.ref ?? null);
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const [preview, setPreview] = useState<Preview>(null);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const table = useRef<HTMLTableElement>(null);
  const selected = rows.find((i) => i.ref === sel) ?? null;
  const picked = rows.filter((i) => checked.has(i.ref));

  // The list changes under a refresh: keep the selection on a row that is still listed.
  useEffect(() => {
    if (sel !== null && !rows.some((i) => i.ref === sel)) setSel(rows[0]?.ref ?? null);
  }, [rows, sel]);

  const selectedState = selected?.state;
  useEffect(() => {
    if (sel === null) return;
    let live = true;
    loadIncidentPreview(project, sel).then(
      (r) => live && setPreview({ ref: sel, result: r.ok ? r.preview : null }),
      () => live && setPreview({ ref: sel, result: null }),
    );
    return () => {
      live = false;
    };
  }, [project, sel, selectedState]);

  const respond = (targets: IncidentListItem[], action: Action) => {
    const todo = targets.filter((i) => can(i, action));
    if (pending || todo.length === 0 || !canRespond) return;
    setError("");
    start(async () => {
      const results = await Promise.all(todo.map((i) => respondToIncident(project, i.ref, action)));
      const failed = results.filter((r) => !r.ok);
      if (failed.length > 0) setError(todo.length === 1 && !failed[0].ok ? failed[0].error : `${failed.length} of ${todo.length} incidents couldn’t be changed. Reload the page and try again.`);
      setChecked(new Set());
      router.refresh();
    });
  };

  const toggle = (ref: number) =>
    setChecked((c) => {
      const next = new Set(c);
      if (!next.delete(ref)) next.add(ref);
      return next;
    });

  const move = (by: number) => {
    if (rows.length === 0) return;
    const at = rows.findIndex((i) => i.ref === sel);
    const next = rows[Math.min(rows.length - 1, Math.max(0, at + by))];
    setSel(next.ref);
    table.current?.querySelector(`[data-ref="${next.ref}"]`)?.scrollIntoView({ block: "nearest" });
  };

  // Keys act on the list only while nothing else takes them: not in a field, not with a modifier.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
    const onControl = e.target instanceof HTMLElement && e.target.closest("a, button");
    const k = e.key;
    if (k === "j" || k === "ArrowDown") move(1);
    else if (k === "k" || k === "ArrowUp") move(-1);
    else if (k === "x" && canRespond && sel !== null) toggle(sel);
    else if (k === "a" && selected) respond(picked.length ? picked : [selected], "acknowledge");
    else if (k === "e" && selected) respond(picked.length ? picked : [selected], "resolve");
    else if (k === "Enter" && selected && !onControl) router.push(incidentHref(project, selected.ref));
    else if (k === "Escape" && checked.size > 0) setChecked(new Set());
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const all = rows.length > 0 && checked.size === rows.length;
  const columns = canRespond ? 8 : 6;
  return (
    <div className="inq">
      <div className="inq-list">
        <table ref={table} className="st-table inq-table" aria-label="Incidents">
          <thead>
            <tr>
              {canRespond ? (
                <th scope="col" className="inq-check">
                  <input type="checkbox" aria-label="Select every incident" checked={all} onChange={() => setChecked(all ? new Set() : new Set(rows.map((i) => i.ref)))} />
                </th>
              ) : null}
              <th scope="col">Incident</th>
              <th scope="col" className="st-num" title="Failed or slow requests since the incident began">
                Failures
              </th>
              <th scope="col">Trend</th>
              <th scope="col">Hit</th>
              <th scope="col" className="st-num">
                Lasted
              </th>
              <th scope="col">Owner</th>
              {canRespond ? (
                <th scope="col" className="inq-acts">
                  <span className="st-sr-text">Actions</span>
                </th>
              ) : null}
            </tr>
          </thead>
          {groups.map((g) => (
            <tbody key={g.state}>
              {showGroups ? (
                <tr className="st-group">
                  <th scope="colgroup" colSpan={columns}>
                    <span className={`inl-dot inl-dot--${g.state}`} aria-hidden="true" />
                    {g.label}
                    <span className="st-group__count">{g.rows.length}</span>
                  </th>
                </tr>
              ) : null}
              {g.rows.map((i) => (
                <Row key={i.id} project={project} incident={i} now={now} tz={tz} selected={i.ref === sel} checked={checked.has(i.ref)} canRespond={canRespond} pending={pending} onSelect={() => setSel(i.ref)} onCheck={() => toggle(i.ref)} onRespond={(a) => respond([i], a)} />
              ))}
            </tbody>
          ))}
        </table>
        <p className="inq-keys" aria-hidden="true">
          <kbd>j</kbd> <kbd>k</kbd> move{canRespond ? <> · <kbd>x</kbd> select · <kbd>a</kbd> acknowledge · <kbd>e</kbd> resolve</> : null} · <kbd>Enter</kbd> open
        </p>
        {error ? (
          <p className="os-status err inq-error" role="status" aria-live="polite">
            {error}
          </p>
        ) : null}
      </div>

      {selected ? <PreviewPane project={project} incident={selected} preview={preview?.ref === selected.ref ? preview.result : undefined} canRespond={canRespond} pending={pending} now={now} tz={tz} onRespond={(a) => respond([selected], a)} /> : null}

      {picked.length > 0 ? (
        <div className="inq-bulk" role="region" aria-label="Selected incidents">
          <span className="inq-bulk__count">{plural(picked.length, "incident")} selected</span>
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" disabled={pending || !picked.some((i) => can(i, "acknowledge"))} onClick={() => respond(picked, "acknowledge")}>
            Acknowledge
          </button>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending || !picked.some((i) => can(i, "resolve"))} onClick={() => respond(picked, "resolve")}>
            Resolve
          </button>
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setChecked(new Set())}>
            Clear
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Row({
  project,
  incident: i,
  now,
  tz,
  selected,
  checked,
  canRespond,
  pending,
  onSelect,
  onCheck,
  onRespond,
}: {
  project: string;
  incident: IncidentListItem;
  now: number;
  tz: string;
  selected: boolean;
  checked: boolean;
  canRespond: boolean;
  pending: boolean;
  onSelect: () => void;
  onCheck: () => void;
  onRespond: (a: Action) => void;
}) {
  const apps = (i.apps ?? []).map((a) => a.name).join(", ");
  const reopened = i.reopen_count ?? 0;
  const impact = i.impact;
  const failures = impact?.failures ?? null;
  return (
    <tr
      className={`inq-row inq-row--${i.severity}`}
      data-ref={i.ref}
      data-selected={selected || undefined}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest("a, button, input")) onSelect();
      }}
    >
      {canRespond ? (
        <td className="inq-check">
          <input type="checkbox" aria-label={`Select ${i.reference}`} checked={checked} onChange={onCheck} />
        </td>
      ) : null}
      <th scope="row">
        <div className="inl-text">
          <Link className="inl-title" href={incidentHref(project, i.ref)} onFocus={onSelect}>
            {incidentTitle(i.title)}
          </Link>
          <span className="inl-meta">
            <span className="st-id">{i.reference}</span>
            <span className={`inq-sev inq-sev--${i.severity}`}>{cap(i.severity)}</span>
            {apps ? <span>{apps}</span> : null}
            <span>{i.environment}</span>
            {i.state === "acknowledged" ? <span>Acknowledged</span> : null}
            {reopened > 0 ? <span className="inl-flag">Reopened{reopened > 1 ? ` ×${reopened}` : ""}</span> : null}
            {i.muted ? <span className="inl-flag inl-flag--muted">Muted</span> : null}
            {i.quiet ? <span className="inl-flag inl-flag--muted">Quiet</span> : null}
            <span className="st-sr-text">{STATE_LABEL[i.state]}</span>
          </span>
          {i.cause ? <span className="inl-cause">{i.cause.title}</span> : null}
        </div>
      </th>
      <td className="st-num">
        {failures !== null ? (
          <>
            <span className="inq-big">{formatCount(failures)}</span>
            {impact && impact.peak_failing_share > 0 ? <span className="inl-sub">{formatPercent(impact.peak_failing_share, { digits: 0 })} at peak</span> : null}
          </>
        ) : impact && impact.peak_failing_share > 0 ? (
          <span className="inq-big">{formatPercent(impact.peak_failing_share, { digits: 0 })}</span>
        ) : (
          <span className="st-quiet">–</span>
        )}
      </td>
      <td>{impact?.failure_trend ? <StreamSpark values={impact.failure_trend} label={`Failures since ${i.reference} began`} /> : <span className="st-quiet">–</span>}</td>
      <td className="inq-hit">
        {impact && (impact.affected_consumers > 0 || impact.endpoint_count > 0) ? (
          <>
            <span className="inl-dur">{impact.affected_consumers > 0 ? plural(impact.affected_consumers, "consumer") : "No consumer"}</span>
            {impact.endpoint_count > 0 ? <span className="inl-sub">{plural(impact.endpoint_count, "endpoint")}</span> : null}
          </>
        ) : (
          <span className="st-quiet">–</span>
        )}
      </td>
      <td className="st-num">
        <span className="inl-dur">{formatSpan(incidentDuration(i, now))}</span>
        <span className="inl-sub" title={formatExact(i.started_at, tz)}>
          {i.resolved_at ? `ended ${formatAgo(i.resolved_at, now)}` : `began ${clock(i.started_at, tz)}`}
        </span>
      </td>
      <td className="inq-owner">{i.assignee?.name ?? <span className="st-quiet">Unassigned</span>}</td>
      {canRespond ? (
        <td className="inq-acts is-stream__actions">
          <span className="is-actions">
            {i.state === "open" ? (
              <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" disabled={pending} onClick={() => onRespond("acknowledge")} aria-label={`Acknowledge ${i.reference}`}>
                Ack
              </button>
            ) : null}
            {i.state !== "resolved" ? (
              <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" disabled={pending} onClick={() => onRespond("resolve")} aria-label={`Resolve ${i.reference}`}>
                Resolve
              </button>
            ) : null}
          </span>
        </td>
      ) : null}
    </tr>
  );
}

/** The selected Incident beside the list: its state, the actions, how it went, what we know. */
function PreviewPane({
  project,
  incident: i,
  preview,
  canRespond,
  pending,
  now,
  tz,
  onRespond,
}: {
  project: string;
  incident: IncidentListItem;
  /** Undefined while loading, null when it could not be read. */
  preview: IncidentPreview | null | undefined;
  canRespond: boolean;
  pending: boolean;
  now: number;
  tz: string;
  onRespond: (a: Action) => void;
}) {
  const impact = i.impact;
  return (
    <aside className="inq-preview" aria-label="Selected incident">
      <p className="inq-preview__ref">
        <span className="inc-ref">{i.reference}</span>
        {autoResolveAt(i) !== null ? <span className="inc-state inc-state--clearing">Clearing</span> : <span className={`inc-state inc-state--${i.state}`}>{STATE_LABEL[i.state]}</span>}
        <span className={`inc-sev inc-sev--${i.severity}`}>{cap(i.severity)}</span>
        <span className="inc-actor" title={formatExact(i.started_at, tz)}>
          began {formatAgo(i.started_at, now)}
        </span>
      </p>
      <h2 className="inq-preview__title">
        <Link className="inl-title" href={incidentHref(project, i.ref)}>
          {incidentTitle(i.title)}
        </Link>
      </h2>
      <div className="inq-preview__acts">
        {canRespond && i.state === "open" ? (
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" disabled={pending} onClick={() => onRespond("acknowledge")}>
            Acknowledge
          </button>
        ) : null}
        {canRespond && i.state !== "resolved" ? (
          <button type="button" className={`ah-btn ${i.state === "open" ? "ah-btn--secondary" : "ah-btn--primary"} ah-btn--sm`} disabled={pending} onClick={() => onRespond("resolve")}>
            Resolve
          </button>
        ) : null}
        <Link className="ah-btn ah-btn--ghost ah-btn--sm" href={incidentHref(project, i.ref)}>
          Open incident
        </Link>
      </div>

      {i.resolve_on_deploy_since ? <p className="inc-note">Resolves on the next deploy</p> : null}

      {preview?.points.length ? <MinuteStrip points={preview.points} tz={tz} /> : null}

      <dl className="inq-preview__facts">
        <div>
          <dt>Peak failing</dt>
          <dd>{impact && impact.peak_failing_share > 0 ? formatPercent(impact.peak_failing_share, { digits: 0 }) : "–"}</dd>
        </div>
        <div>
          <dt>Consumers hit</dt>
          <dd>{impact ? formatCount(impact.affected_consumers) : "–"}</dd>
        </div>
        <div>
          <dt>Lasted</dt>
          <dd>{formatSpan(incidentDuration(i, now))}</dd>
        </div>
        <div>
          <dt>Alerts firing</dt>
          <dd>{preview ? `${preview.alerts.firing} of ${preview.alerts.total}` : "–"}</dd>
        </div>
      </dl>

      {preview === undefined ? (
        <p className="inc-note" role="status">
          Reading the diagnosis…
        </p>
      ) : preview === null ? (
        <p className="inc-note">We couldn’t load the diagnosis just now.</p>
      ) : (
        <>
          {preview.cause ? (
            <section className="inq-preview__block" aria-label="Cause">
              <h3>Cause</h3>
              <p>{preview.cause}</p>
            </section>
          ) : null}
          {preview.diagnosis.length > 0 ? (
            <section className="inq-preview__block" aria-label="Diagnosis">
              <h3>Diagnosis</h3>
              <ul className="inq-diag">
                {preview.diagnosis.map((d) => (
                  <li key={d.label} data-state={d.state}>
                    <span className="inq-diag__label">
                      {d.label} <span className="inq-diag__state">{DIAGNOSIS_STATE[d.state]}</span>
                    </span>
                    <span className="inq-diag__reason">{d.reason}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <p className="inc-note">The diagnosis appears once the evidence is captured, a moment after the incident opens.</p>
          )}
        </>
      )}
    </aside>
  );
}
