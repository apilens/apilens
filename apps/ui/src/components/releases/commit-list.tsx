"use client";

import { useState } from "react";
import type { ReleaseCommit } from "@/lib/identity";
import { authorText, filesText, formatWhen, shortSha, subject } from "@/lib/releases";
import { suspectCount } from "@/lib/suspects";
import { useTimeZone } from "@/lib/time-zone-context";

/**
 * The Commits tab's rows (Figma RL5): sha, subject, how many files, author and time; a whole row
 * opens to the files it changed (with their change letter), the newest commit open to start. A commit
 * that Issues name as their suspect says so in plain words (Figma Release/Commit row, State=Suspect).
 */
export function CommitList({ commits, suspects = {} }: { commits: readonly ReleaseCommit[]; suspects?: Readonly<Record<string, number>> }) {
  const tz = useTimeZone();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(commits.length ? [commits[0].sha] : []));
  const toggle = (sha: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(sha)) n.delete(sha);
      else n.add(sha);
      return n;
    });
  return (
    <ul className="rel-commits" style={{ margin: 0, padding: 0, listStyle: "none" }} aria-label="Commits">
      {commits.map((c) => {
        const files = c.files ?? [];
        const isOpen = open.has(c.sha) && files.length > 0;
        const id = `rel-files-${c.sha}`;
        return (
          <li key={c.sha} className="rel-commit" data-open={isOpen}>
            <button type="button" className="rel-commit__row" aria-expanded={files.length ? isOpen : undefined} aria-controls={files.length ? id : undefined} onClick={() => toggle(c.sha)}>
              <svg viewBox="0 0 16 16" aria-hidden="true" style={{ visibility: files.length ? undefined : "hidden" }}>
                <path d="M6 4l4 4-4 4" />
              </svg>
              <span className="rel-mono rel-muted" style={{ fontSize: 12 }}>
                {shortSha(c.sha)}
              </span>
              <span className="rel-commit__msg" title={c.message}>
                {subject(c.message)}
              </span>
              <span className="rel-commit__suspect">{suspectCount(suspects[c.sha] ?? 0)}</span>
              <span className="rel-mono rel-soft rel-num" style={{ fontSize: 12 }}>
                {filesText(files.length)}
              </span>
              <span className="rel-soft" style={{ fontSize: 12 }}>
                {authorText(c)}
              </span>
              <span className="rel-mono rel-soft rel-num" style={{ fontSize: 12 }}>
                {formatWhen(c.committed_at, tz)}
              </span>
            </button>
            {isOpen ? (
              <ul className="rel-commit__files" id={id} aria-label={`Files changed by ${shortSha(c.sha)}`}>
                {files.map((f) => (
                  <li key={f.path}>
                    <span title={{ A: "added", M: "modified", D: "deleted", R: "renamed" }[f.change]}>{f.change}</span>
                    {f.path}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
