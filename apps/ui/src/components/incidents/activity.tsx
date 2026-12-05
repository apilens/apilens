"use client";

import { useState } from "react";
import type { TimelineEntry } from "@/lib/identity";
import { actorText, timelineText } from "@/lib/incidents";
import { formatExact } from "@/lib/passkey-settings";
import { IncidentComment } from "./respond";

/** Rows shown before "Show all". */
const FOLDED = 5;
/** Alerts joining and resolving: the Alerts block already shows them, so Activity hides them until asked. */
const ALERT_KINDS = new Set(["alert_joined", "alert_resolved"]);

type Row = { entry: TimelineEntry; text: string; actor: string; count: number };

/**
 * Timeline entries newest first, with a run of the same entry (the same Alert joining for several
 * endpoints, say) folded into one row with a count, so state changes and comments stay visible.
 */
export function groupTimeline(entries: readonly TimelineEntry[]): Row[] {
  const rows: Row[] = [];
  for (const entry of [...entries].reverse()) {
    const text = timelineText(entry);
    const actor = actorText(entry);
    const last = rows[rows.length - 1];
    if (last && entry.kind !== "commented" && last.text === text && last.actor === actor) last.count++;
    else rows.push({ entry, text, actor, count: 1 });
  }
  return rows;
}

/** The Activity column: a comment box, then what people and APILens did, newest first, folded after a few rows. Alert events show on request. */
export function IncidentActivity({ project, incidentRef, timeline, tz }: { project: string; incidentRef: number; timeline: TimelineEntry[]; tz: string }) {
  const [all, setAll] = useState(false);
  const [alerts, setAlerts] = useState(false);
  const alertCount = timeline.filter((e) => ALERT_KINDS.has(e.kind)).length;
  const rows = groupTimeline(alerts ? timeline : timeline.filter((e) => !ALERT_KINDS.has(e.kind)));
  const shown = all ? rows : rows.slice(0, FOLDED);
  return (
    <section className="inc-side__block" aria-labelledby="inc-activity-h">
      <h2 id="inc-activity-h">Activity</h2>
      <IncidentComment project={project} incidentRef={incidentRef} />
      <ol className="inc-activity" aria-label="Timeline">
        {shown.map(({ entry, text, actor, count }) => (
          <li key={entry.id} className={`inc-activity__item inc-activity__item--${entry.kind}`}>
            <span className="inc-activity__dot" aria-hidden="true" />
            <div className="inc-activity__body">
              {entry.kind === "commented" ? (
                <p className="inc-activity__comment">{text}</p>
              ) : (
                <p>
                  <strong>{text}</strong>
                  {count > 1 ? <span className="inc-count"> ×{count}</span> : null}
                </p>
              )}
              <p className="inc-actor">
                {actor} · <time dateTime={entry.at}>{formatExact(entry.at, tz)}</time>
              </p>
            </div>
          </li>
        ))}
      </ol>
      <div className="inc-activity__more">
        {rows.length > FOLDED ? (
          <button type="button" className="inc-linkbtn" onClick={() => setAll(!all)}>
            {all ? "Show less" : `Show all ${rows.length}`}
          </button>
        ) : null}
        {alertCount > 0 ? (
          <button type="button" className="inc-linkbtn" onClick={() => setAlerts(!alerts)} aria-pressed={alerts}>
            {alerts ? "Hide alert events" : `Show ${alertCount} alert events`}
          </button>
        ) : null}
      </div>
    </section>
  );
}
