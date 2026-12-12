import Link from "next/link";
import type { SuspectCommit, SuspectCommits } from "@/lib/identity";
import { sourceHref } from "@/lib/repository";

const MATCH_LABEL = { line: "Last changed this line", file: "Changed this file" } as const;

const day = (iso: string) => iso.slice(0, 10);
const frameLocation = (c: SuspectCommit) => `${c.file}${c.line ? `:${c.line}` : ""}`;

function Commit({ commit }: { commit: SuspectCommit }) {
  const href = sourceHref(commit.url);
  return (
    <li className="inc-suspects__commit" data-match={commit.match}>
      {href ? (
        <a className="inc-link" href={href} target="_blank" rel="noreferrer noopener">
          {commit.message || commit.sha.slice(0, 7)}
        </a>
      ) : (
        <span>{commit.message || commit.sha.slice(0, 7)}</span>
      )}
      <span className="inc-suspects__meta">
        {commit.author} · <time dateTime={commit.time}>{day(commit.time)}</time> · <code>{commit.sha.slice(0, 7)}</code>
      </span>
      <span className="inc-suspects__meta">
        <code>{frameLocation(commit)}</code> · {MATCH_LABEL[commit.match]}
      </span>
    </li>
  );
}

/**
 * The commits of a Deploy that likely introduced the fault, line matches first, with the frame each
 * touched. It also says when only the latest 250 commits of a larger range were checked, and why
 * nothing is known when that is the case. Messages and authors come from the repository, so they
 * are only ever rendered as text.
 */
export function SuspectCommitsBlock({ project, suspects }: { project: string; suspects: SuspectCommits | undefined }) {
  if (!suspects) return null;
  return (
    <div className="inc-suspects" role="group" aria-label="Suspect commits" data-state={suspects.state} data-untrusted={suspects.untrusted}>
      <strong className="inc-suspects__title">Suspect commits</strong>
      {suspects.state === "pending" ? <p className="inc-note">Looking for Suspect commits.</p> : null}
      {suspects.state === "not_known" ? (
        <p className="inc-note">
          Not known: {suspects.reason}
          {suspects.setup ? (
            <>
              {" "}
              <Link className="inc-link" href={`/project/${project}${suspects.setup.path}`}>
                {suspects.setup.label}
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
      {suspects.state === "found" ? (
        <>
          {suspects.partial || suspects.commits.length === 0 ? <p className="inc-note">{suspects.reason}</p> : null}
          {suspects.commits.length > 0 ? (
            <ol className="inc-suspects__list">
              {suspects.commits.map((c) => (
                <Commit key={c.sha} commit={c} />
              ))}
            </ol>
          ) : null}
          {suspects.compare_url && sourceHref(suspects.compare_url) ? (
            <a className="inc-link" href={sourceHref(suspects.compare_url) ?? undefined} target="_blank" rel="noreferrer noopener">
              Compare changes
            </a>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
