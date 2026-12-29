"use client";

import { useId, useRef, useState } from "react";
import { actorName, auditSentence, changedFields, fieldValue, relativeTime } from "@/lib/audit";
import type { AuditEvent } from "@/lib/identity";
import { formatExact } from "@/lib/passkey-settings";
import { zonedParts } from "@/lib/time-zone";
import { CopyValue } from "../copy-value";
import { CloseButton, Dialog } from "../dialog";
import { Avatar } from "../settings/settings";
import { useTimeZone } from "@/lib/time-zone-context";

/** Where an event happened on the organization's log: its project, or the organization itself. */
function ProjectCell({ e }: { e: AuditEvent }) {
  return e.project ? <span>{e.project.name || e.project.slug}</span> : <span className="pk-muted">Organization</span>;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
const dayKeyOf = (t: number, tz: string) => {
  const p = zonedParts(t, tz);
  return `${p.year}-${pad(p.month + 1)}-${pad(p.day)}`;
};

/**
 * Events grouped by the calendar day they happened on in `tz`, newest first as given: "Today",
 * "Yesterday", then the date ("Dec 24", with the year when it is not this year's).
 */
export function groupByDay<E extends Pick<AuditEvent, "time">>(events: readonly E[], tz: string, now: number): { key: string; label: string; events: E[] }[] {
  const today = dayKeyOf(now, tz);
  const yesterday = dayKeyOf(now - 86_400_000, tz);
  const year = zonedParts(now, tz).year;
  const groups: { key: string; label: string; events: E[] }[] = [];
  for (const e of events) {
    const t = Date.parse(e.time);
    const key = Number.isNaN(t) ? "unknown" : dayKeyOf(t, tz);
    let group = groups.find((g) => g.key === key);
    if (!group) {
      let label = "Unknown day";
      if (key === today) label = "Today";
      else if (key === yesterday) label = "Yesterday";
      else if (key !== "unknown") {
        const p = zonedParts(t, tz);
        label = `${MONTHS[p.month]} ${p.day}${p.year === year ? "" : `, ${p.year}`}`;
      }
      group = { key, label, events: [] };
      groups.push(group);
    }
    group.events.push(e);
  }
  return groups;
}

/** The wall time of an event in `tz`, 24-hour: "12:40". */
export function clockTime(iso: string, tz: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const p = zonedParts(t, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * A sentence split for the feed: who (bold), what they did, and the thing it was done to (mono),
 * found by its label in the sentence. Parts not found are left in the plain text.
 */
export function sentenceParts(sentence: string, actor: string, target: string | undefined): { actor: string; before: string; object: string; after: string } {
  const hasActor = actor !== "" && sentence.startsWith(actor);
  const rest = hasActor ? sentence.slice(actor.length) : sentence;
  const at = target ? rest.lastIndexOf(target) : -1;
  if (!target || at < 0) return { actor: hasActor ? actor : "", before: rest, object: "", after: "" };
  return { actor: hasActor ? actor : "", before: rest.slice(0, at), object: target, after: rest.slice(at + target.length) };
}

/** Up to two initials of a name: "Neel Bhatt" → "NB". */
const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("")
    .slice(0, 2) || "?";

/**
 * The Activity feed (#812, Figma 09): events grouped by day, each a row with who did it, what in a
 * sentence (the thing it was done to in mono) and the time at the right; on the organization's audit
 * log (`scope` org, #813) also the project. Each row is a button that opens the detail panel.
 * `labels` names each action (`auditActions`); `now` is the load time.
 */
export function ActivityFeed({
  events,
  labels,
  now,
  scope = "project",
}: {
  events: AuditEvent[];
  labels: Record<string, string>;
  now: number;
  scope?: "project" | "org";
}) {
  const org = scope === "org";
  const tz = useTimeZone();
  const [open, setOpen] = useState<AuditEvent | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const captionId = useId();

  return (
    <>
      <p id={captionId} className="sr-only">
        {org ? "Activity in this organization" : "Activity on this project"}, newest first. Select an event to see its details.
      </p>
      {groupByDay(events, tz, now).map((g) => (
        <section key={g.key} className="acl-day" aria-label={g.label}>
          <h2 className="acl-day__h">{g.label}</h2>
          <ul className="acl-list" aria-describedby={captionId}>
            {g.events.map((e) => {
              const actor = actorName(e);
              const parts = sentenceParts(auditSentence(e), actor, e.target?.label || undefined);
              return (
                <li key={e.id}>
                  <button
                    type="button"
                    className="acl-row"
                    onClick={(ev) => {
                      opener.current = ev.currentTarget;
                      setOpen(e);
                    }}
                  >
                    <Avatar initials={e.actor.type === "system" ? "S" : initialsOf(actor)} seed={e.actor.id || actor} muted={e.actor.type === "system"} />
                    <span className="acl-what">
                      {parts.actor ? <b>{parts.actor}</b> : null}
                      {parts.before}
                      {parts.object ? <code>{parts.object}</code> : null}
                      {parts.after}
                    </span>
                    {org ? (
                      <span className="acl-project">
                        <ProjectCell e={e} />
                      </span>
                    ) : null}
                    <time className="acl-time" dateTime={e.time} title={`${formatExact(e.time, tz)} · ${relativeTime(e.time, tz, now)}`}>
                      {clockTime(e.time, tz)}
                    </time>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {open ? (
        <ActivityDetail
          event={open}
          label={labels[open.action]}
          now={now}
          org={org}
          onClose={() => {
            setOpen(null);
            opener.current?.focus();
          }}
        />
      ) : null}
    </>
  );
}

/**
 * One event in full, as a modal side panel: every field, the request id with copy, and the changed
 * fields before and after. Escape, the close button and a click outside close it; focus then goes
 * back to the row it was opened from.
 */
function ActivityDetail({ event: e, label, now, org, onClose }: { event: AuditEvent; label: string | undefined; now: number; org: boolean; onClose: () => void }) {
  const tz = useTimeZone();
  const titleId = useId();


  const changes = changedFields(e.changes);
  return (
    <Dialog drawer onClose={onClose} labelledBy={titleId}>
      <div className="ah-drawer__in">
        <header className="ah-drawer__head">
          <div>
            <h2 id={titleId} className="ah-drawer__title">
              {auditSentence(e)}
            </h2>
            <p className="ah-drawer__sub">
              <time dateTime={e.time}>{formatExact(e.time, tz)}</time> · {relativeTime(e.time, tz, now)}
            </p>
          </div>
          <CloseButton onClick={onClose} label="Close event details" />
        </header>

        <div className="ah-drawer__body">
          <dl className="acl-fields">
            <div>
              <dt>Action</dt>
              <dd>
                {label ? `${label} ` : null}
                <code className="acl-mono">{e.action}</code>
              </dd>
            </div>
            <div>
              <dt>Who</dt>
              <dd>
                {e.actor.label || (e.actor.type === "system" ? "System" : "Unknown")}
                {e.actor.id ? <span className="acl-mono pk-muted acl-id">{e.actor.id}</span> : null}
              </dd>
            </div>
            {org ? (
              <div>
                <dt>Project</dt>
                <dd>
                  <ProjectCell e={e} />
                </dd>
              </div>
            ) : null}
            <div>
              <dt>Target</dt>
              <dd>
                {e.target ? (
                  <>
                    {e.target.label || "–"} <span className="pk-muted">{e.target.type.replace(/_/g, " ")}</span>
                    <span className="acl-mono pk-muted acl-id">{e.target.id}</span>
                  </>
                ) : (
                  "–"
                )}
              </dd>
            </div>
            <div>
              <dt>IP address</dt>
              <dd className="acl-mono">{e.ip || "–"}</dd>
            </div>
            <div>
              <dt>User agent</dt>
              <dd className="acl-ua">{e.user_agent || "–"}</dd>
            </div>
            <div>
              <dt>Request id</dt>
              <dd>{e.request_id ? <CopyValue value={e.request_id} label="request id" /> : <span className="pk-muted">None: this happened outside a request</span>}</dd>
            </div>
            <div>
              <dt>Event id</dt>
              <dd className="acl-mono">{e.id}</dd>
            </div>
          </dl>

          <h3 className="acl-panel__h">Changes</h3>
          {changes.length === 0 ? (
            <p className="pk-muted acl-none">This event records no changed fields.</p>
          ) : (
            <table className="acl-changes">
              <caption className="pk-sr">Changed fields, before and after</caption>
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col">Before</th>
                  <th scope="col">After</th>
                </tr>
              </thead>
              <tbody>
                {changes.map((c) => (
                  <tr key={c.field}>
                    <th scope="row" className="acl-mono">
                      {c.field}
                    </th>
                    <td className="acl-mono acl-before">{fieldValue(c.before)}</td>
                    <td className="acl-mono acl-after">{fieldValue(c.after)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Dialog>
  );
}
