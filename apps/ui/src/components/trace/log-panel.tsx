"use client";

import type { LightLog } from "@/lib/identity";
import { levelTone } from "@/lib/request-detail";
import { looseReason } from "@/lib/span-details";
import { traceDuration } from "@/lib/trace";
import { Icon } from "../icons";
import { LogEntry } from "./log-entry";
import "./span-panel.css";

/** A log that stands under no span of the tree, in the span panel's place: why, and the log in full. */
export function LogPanel({ project, traceId, log, traceStartMs, onClose }: { project: string; traceId: string; log: LightLog; traceStartMs: number; onClose: () => void }) {
  const at = Date.parse(log.timestamp) - traceStartMs;
  const tone = levelTone(log.level);
  return (
    <section className="trs" aria-label="Log details">
      <header className="trs-head">
        <div className="trs-head__text">
          <h2 className="trs-short">
            <span className="trs-short__text">Log</span>
          </h2>
          <p className="trs-meta">
            <span className={`trs-log__level${tone === "plain" ? "" : ` is-${tone}`}`}>{log.level.toUpperCase()}</span>
            {Number.isFinite(at) ? <span className="trs-meta__item">at {traceDuration(Math.max(0, at))}</span> : null}
          </p>
        </div>
        <div className="trs-head__actions">
          <button type="button" className="trs-icon" aria-label="Close log details" title="Close (Esc)" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
      </header>
      <div className="trs-body">
        <p className="trs-note">{looseReason(log)}</p>
        <ul className="trs-loglist">
          <LogEntry project={project} traceId={traceId} log={log} focused traceStartMs={traceStartMs} />
        </ul>
      </div>
    </section>
  );
}
