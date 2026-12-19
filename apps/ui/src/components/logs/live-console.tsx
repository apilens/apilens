"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import type { LogRow } from "@/lib/identity";
import { LEVEL_LABEL, type LogsQuery, levelKey, logsHref, mergeLive } from "@/lib/logs";
import { LogTime } from "./log-time";

const BOTTOM_SLACK_PX = 24;

/**
 * Live as a console: each read of the newest logs (Live re-reads the page every few seconds) adds
 * the lines not seen yet at the bottom, and the view follows them. Scrolling up pauses following
 * so a line can be read; a button counts what arrived meanwhile and goes back to the newest.
 */
export function LiveConsole({ project, query: q, rows }: { project: string; query: LogsQuery; rows: readonly LogRow[] }) {
  const box = useRef<HTMLOListElement>(null);
  const [lines, setLines] = useState(() => mergeLive<LogRow>([], rows).lines);
  const [readRows, setReadRows] = useState(rows);
  const [following, setFollowing] = useState(true);
  const [unseen, setUnseen] = useState(0);

  if (rows !== readRows) {
    const merged = mergeLive(lines, rows);
    setReadRows(rows);
    setLines(merged.lines);
    if (!following) setUnseen(unseen + merged.added);
  }

  useLayoutEffect(() => {
    const el = box.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [lines, following]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK_PX;
    setFollowing(atBottom);
    if (atBottom) setUnseen(0);
  };

  return (
    <section className="lg-console-wrap" aria-label="Live logs">
      <p className="lg-console__state">{following ? "Following the newest logs. Scroll up to pause." : "Paused while you read. New logs keep arriving below."}</p>
      <ol className="lg-console" ref={box} onScroll={onScroll} tabIndex={0}>
        {lines.map((l) => {
          const level = levelKey(l.level);
          return (
            <li key={l.id} className={`lg-console__line lg-row--${level}`}>
              <span className="lg-time">
                <LogTime at={l.timestamp} />
              </span>
              <span className={`lg-level lg-level--${level}`}>{LEVEL_LABEL[l.level] ?? l.level.toLowerCase()}</span>
              <Link className="lg-console__msg" href={logsHref(project, q, { log: l.id })} scroll={false}>
                {l.message || "(empty message)"}
              </Link>
            </li>
          );
        })}
      </ol>
      <div className="lg-console__jump" aria-live="polite">
        {!following ? (
          <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => setFollowing(true)}>
            {unseen > 0 ? `${unseen} new ${unseen === 1 ? "log" : "logs"}: back to the newest` : "Back to the newest"}
          </button>
        ) : null}
      </div>
    </section>
  );
}
