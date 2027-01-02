"use client";

import { useId, useState } from "react";
import type { TracePerformanceFinding, TraceSummary } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { findingText, noticeTexts, traceNotices } from "@/lib/trace";
import type { TraceTree } from "@/lib/trace-tree";
import { Notice } from "../notice";

/** What is missing from the trace on screen (Figma 647:4217 and 647:5518): every sentence that applies, in one notice. */
export function MissingNotice({
  summary,
  trace,
  start,
  onLoadWhole,
}: {
  summary: TraceSummary | null;
  trace: Parameters<typeof traceNotices>[1];
  /** The start time the trace was read around. */
  start: string;
  onLoadWhole: () => void;
}) {
  const tz = useTimeZone();
  const kinds = traceNotices(summary, trace);
  if (kinds.length === 0) return null;
  return (
    <Notice className="trp-notice">
      <p>
        {noticeTexts(kinds, summary, trace, start, tz).join(" ")}
        {kinds.includes("limited") ? (
          <>
            {" "}
            <button type="button" className="trp-link" onClick={onLoadWhole}>
              Load the whole trace
            </button>
          </>
        ) : null}
      </p>
    </Notice>
  );
}

function Finding({ finding, tree }: { finding: TracePerformanceFinding; tree: TraceTree }) {
  const { text, title } = findingText(finding, tree.spans.get(finding.parent_span_id)?.span.name ?? "");
  return <span title={title}>{text}</span>;
}

/** The performance findings of the trace (Figma 641:782): the first, and the others on request. */
export function FindingsNotice({ findings, tree }: { findings: readonly TracePerformanceFinding[]; tree: TraceTree }) {
  const [all, setAll] = useState(false);
  const listId = useId();
  const [first, ...others] = findings;
  if (!first) return null;
  return (
    <Notice tone="warn" className="trp-notice">
      <p>
        <Finding finding={first} tree={tree} />
        {others.length > 0 ? (
          <>
            {" "}
            <button type="button" className="trp-link" aria-expanded={all} aria-controls={all ? listId : undefined} onClick={() => setAll((v) => !v)}>
              {all ? "Show less" : `Show ${others.length} more`}
            </button>
          </>
        ) : null}
      </p>
      {all ? (
        <ul id={listId} className="trp-findings" tabIndex={0} aria-label="More findings">
          {others.map((f, i) => (
            <li key={`${f.detector}-${f.span_id}-${i}`}>
              <Finding finding={f} tree={tree} />
            </li>
          ))}
        </ul>
      ) : null}
    </Notice>
  );
}
