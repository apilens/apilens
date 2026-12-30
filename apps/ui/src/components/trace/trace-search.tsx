"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TraceMatches } from "@/lib/identity";
import { MAX_FIND, MIN_FIND, askTrace, matchText, traceApi } from "@/lib/trace";
import type { TraceMatchesAnswer } from "@/lib/trace-read";
import { type TraceTree, matchesInList, stepMatch } from "@/lib/trace-tree";
import { Icon } from "../icons";
import "./trace-search.css";

/** How long typing must stop before the trace is searched. */
const WAIT_MS = 250;

/** The matches the waterfall marks, and the one the search stands on. */
export interface Found {
  ids: ReadonlySet<string>;
  current: string;
}
export const NOTHING_FOUND: Found = { ids: new Set(), current: "" };

type State = { state: "idle" | "searching" | "failed" } | { state: "done"; ids: string[]; total: number };

const Arrow = ({ up }: { up: boolean }) => (
  <svg className="cp-ic" viewBox="0 0 24 24" aria-hidden="true">
    {up ? <path d="M12 19V5M5 12l7-7 7 7" /> : <path d="M12 5v14M19 12l-7 7-7-7" />}
  </svg>
);

/**
 * "Search this trace by name or attribute" (Figma 651:4819): searches when typing stops, says how
 * many spans match, and steps through the ones in the list without another read. A match is marked
 * and scrolled to, not selected, so the span details stay as they are.
 */
export function TraceSearch({
  project,
  traceId,
  start,
  tree,
  onFound,
}: {
  project: string;
  traceId: string;
  /** The start time the spans on screen were read around, "" for every stored day. */
  start: string;
  tree: TraceTree;
  onFound: (found: Found) => void;
}) {
  const [text, setText] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<State>({ state: "idle" });
  const [current, setCurrent] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const q = text.trim();
  const searching = [...q].length >= MIN_FIND;

  const show = useCallback((ids: readonly string[], at: string) => {
    setCurrent(at);
    onFound(ids.length > 0 ? { ids: new Set(ids), current: at } : NOTHING_FOUND);
  }, [onFound]);

  useEffect(() => {
    show([], "");
    if (!searching) return setResult({ state: "idle" });
    setResult({ state: "searching" });
    const stop = new AbortController();
    const timer = window.setTimeout(async () => {
      const a = await askTrace<TraceMatchesAnswer>(traceApi(project, traceId, "search", { q, start }), stop.signal);
      if (a === undefined) return;
      if (a === null) return setResult({ state: "failed" });
      // Without a stored span there is nothing to match.
      const found: Pick<TraceMatches, "span_ids" | "total"> = a === "missing" ? { span_ids: [], total: 0 } : a.matches;
      const { ids } = matchesInList(tree, found.span_ids);
      setResult({ state: "done", ids, total: found.total });
      show(ids, stepMatch(ids, "", 1));
    }, WAIT_MS);
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [q, searching, attempt, project, traceId, start, tree, show]);

  // The marks go with the field.
  useEffect(() => () => onFound(NOTHING_FOUND), [onFound]);

  const step = (by: 1 | -1) => {
    if (result.state === "done") show(result.ids, stepMatch(result.ids, current, by));
  };
  const ids = result.state === "done" ? result.ids : [];

  return (
    <div className="trs" role="search">
      <div className="ah-search trs-field">
        <Icon name="explore" />
        <input
          ref={input}
          type="text"
          role="searchbox"
          aria-label="Search this trace by name or attribute"
          placeholder="Search this trace by name or attribute"
          value={text}
          maxLength={MAX_FIND}
          spellCheck={false}
          autoComplete="off"
          enterKeyHint="search"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            } else if (e.key === "Escape") {
              e.stopPropagation();
              setText("");
            }
          }}
        />
        {text ? (
          <button
            type="button"
            className="trs-x"
            aria-label="Clear search"
            onClick={() => {
              setText("");
              input.current?.focus();
            }}
          >
            <Icon name="x" />
          </button>
        ) : null}
      </div>
      <p className="trs-count" role="status">
        {result.state === "searching" ? "Searching…" : result.state === "failed" ? "Couldn’t search" : result.state === "done" ? matchText(ids.indexOf(current) + 1, ids.length, result.total) : ""}
      </p>
      {result.state === "failed" ? (
        <button type="button" className="trp-link" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      ) : null}
      {ids.length > 0 ? (
        <>
          <button type="button" className="trs-step" aria-label="Previous match" onClick={() => step(-1)}>
            <Arrow up />
          </button>
          <button type="button" className="trs-step" aria-label="Next match" onClick={() => step(1)}>
            <Arrow up={false} />
          </button>
        </>
      ) : null}
    </div>
  );
}
