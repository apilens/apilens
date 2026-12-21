"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState, useTransition } from "react";
import { resolveIssue } from "@/app/project/[project]/errors/actions";
import type { IssueDetail } from "@/lib/identity";
import { type IssueResolution, type ResolveChoice, commitSha, releaseOrderNote, resolveOptions } from "@/lib/issue-releases";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";

/**
 * Resolve, as a menu: now, in the next release, in the current release, or in a commit (a small sha
 * field in place of the items). Under the items, a note says what "next release" means for this
 * app and where the release order is set. Needs `incidents.respond`; IssueActions decides.
 */
export function ResolveMenu({ project, issue }: { project: string; issue: Pick<IssueDetail, "id" | "title" | "current_release" | "release_ordering"> }) {
  const router = useRouter();
  const trigger = useRef<HTMLButtonElement>(null);
  const shaId = useId();
  const [open, setOpen] = useState(false);
  const [commit, setCommit] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const current = issue.current_release ?? null;

  const close = () => {
    setOpen(false);
    setCommit(null);
  };
  const resolve = (choice: ResolveChoice) => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await resolveIssue(project, issue.id, choice);
      if (!result.ok) return setError(result.error);
      close();
      router.refresh();
    });
  };
  const pick = (r: IssueResolution) => {
    if (r === "in_commit") return setCommit("");
    resolve(r === "in_release" && current ? { resolution: r, release: current } : { resolution: r });
  };
  const sha = commit === null ? null : commitSha(commit);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`ah-btn ah-btn--secondary ah-btn--sm isd-resolve__trigger${pending ? " is-loading" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={pending}
        onClick={() => (open ? close() : setOpen(true))}
        aria-label={`Resolve ${issue.title}`}
      >
        Resolve
        <Icon name="chevronDown" />
      </button>
      <PopMenu open={open} onClose={close} triggerRef={trigger} label="Resolve" role={commit === null ? "menu" : "dialog"} width={300} className="isd-resolve">
        <p className="menu-label">Resolve</p>
        {commit === null ? (
          resolveOptions(current).map((o) => (
            <button key={o.resolution} type="button" role="menuitem" className="cp-sitem" disabled={o.disabled || pending} onClick={() => pick(o.resolution)}>
              <span className="lb">{o.label}</span>
            </button>
          ))
        ) : (
          <form
            className="isd-resolve__commit"
            onSubmit={(e) => {
              e.preventDefault();
              if (sha) resolve({ resolution: "in_commit", commit: sha });
            }}
          >
            <label htmlFor={shaId}>Commit that fixes it</label>
            <span className={`ob-in${commit !== "" && sha === null ? " bad" : ""}`}>
              {/* biome-ignore lint/a11y/noAutofocus: the field is the only thing in the dialog the person opened */}
              <input id={shaId} value={commit} onChange={(e) => setCommit(e.target.value)} placeholder="a41c9e2" spellCheck={false} autoComplete="off" autoFocus />
            </span>
            <p className="isd-resolve__hint">Resolved once a release with this commit is seen. Only a later release brings it back.</p>
            <span className="isd-resolve__row">
              <button type="submit" className="ah-btn ah-btn--primary ah-btn--sm" disabled={sha === null || pending}>
                Resolve in commit
              </button>
              <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setCommit(null)}>
                Back
              </button>
            </span>
          </form>
        )}
        <hr />
        <p className="isd-resolve__note">{releaseOrderNote(issue.release_ordering, current)}</p>
        {error ? (
          <p role="alert" className="isd-resolve__error">
            {error}
          </p>
        ) : null}
      </PopMenu>
    </>
  );
}
