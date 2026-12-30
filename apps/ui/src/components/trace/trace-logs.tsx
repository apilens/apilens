"use client";

import type { LightTrace } from "@/lib/identity";
import { spanTitle } from "@/lib/span-title";
import { traceDuration } from "@/lib/trace";
import type { TraceTree } from "@/lib/trace-tree";
import "./header-tabs.css";

/**
 * The Waterfall / Logs tabs over the trace's body: Logs shows only when the trace has logs, with
 * how many beside it.
 */
export function TraceTabs({ tab, logs, onTab }: { tab: "waterfall" | "logs"; logs: number; onTab: (tab: "waterfall" | "logs") => void }) {
  return (
    <div className="trh-tabs" role="tablist" aria-label="Trace views">
      <button type="button" role="tab" className="trh-tab" aria-selected={tab === "waterfall"} onClick={() => onTab("waterfall")}>
        Waterfall
      </button>
      <button type="button" role="tab" className="trh-tab" aria-selected={tab === "logs"} onClick={() => onTab("logs")}>
        Logs<span className="trh-tab__n">{logs.toLocaleString("en-US")}</span>
      </button>
    </div>
  );
}

/**
 * Every log of the trace in one list, oldest first: when (from the trace's start), level, the span
 * it was written in, and the message. A row opens its span in the waterfall, logs and all; a log
 * whose span was not stored has nowhere to go.
 */
export function TraceLogs({ trace, tree, onOpen }: { trace: LightTrace; tree: TraceTree; onOpen: (spanId: string) => void }) {
  const logs = [...trace.logs].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return (
    <div className="trh-logs" role="tabpanel" aria-label="Logs">
      <ul className="trh-logs__list">
        {logs.map((l) => {
          const span = tree.spans.get(l.span_id)?.span;
          const at = Date.parse(l.timestamp) - tree.startMs;
          const tone = /^(error|critical|fatal)/i.test(l.level) ? " is-error" : /^warn/i.test(l.level) ? " is-warn" : "";
          return (
            <li key={l.id}>
              <button type="button" className="trh-log" disabled={!span} title={span ? `Open ${span.name}` : "Its span wasn’t stored"} onClick={() => span && onOpen(l.span_id)}>
                <span className="trh-log__at">{Number.isFinite(at) ? traceDuration(Math.max(0, at)) : "–"}</span>
                <span className={`trh-log__level${tone}`}>{l.level.toUpperCase()}</span>
                <span className="trh-log__span">{span ? spanTitle(span.name).title : "–"}</span>
                <span className="trh-log__msg">{l.message}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {trace.logs_truncated ? <p className="trh-logs__note">Only the first logs of this trace are listed.</p> : null}
    </div>
  );
}
