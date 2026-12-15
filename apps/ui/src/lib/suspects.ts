// Suspect commits (ADR 0026): the commit most likely to have introduced an Issue, shown on the
// Issue and on the Incident it caused. The server works it out (by file from the release's
// commits, or by line with GitHub blame); these are the shapes and the words the card uses.

/** `suspect` of `GET /issues/{id}` and of the Incident detail. */
export interface Suspect {
  sha: string;
  short_sha: string;
  message: string;
  author_name: string;
  author_email: string;
  committed_at: string | null;
  /** How many files the commit changed; 0 when not known. */
  files_changed: number;
  /** The file of the top in-app frame, as the stack trace names it. */
  path: string;
  line: number;
  function: string;
  /** The repository path of that file the commit changed (or blame read). */
  commit_path: string;
  release_id: string | null;
  release_version: string;
  /** The commit's web page; null without a repository link or GitHub connection. */
  url: string | null;
  source: "release_commits" | "blame";
}

/** `GET /releases/{id}/suspects`: which commits of a release are suspects, and of how many Issues. */
export interface ReleaseSuspects {
  commits: { sha: string; issue_count: number; issue_ids: string[] }[];
}

/** The pull request number a merge or squash message ends with, like "(#412)" or "Merge pull request #412". */
export function pullRequestOf(message: string): string | null {
  const first = firstLine(message);
  const m = /\(#(\d+)\)\s*$/.exec(first) ?? /^Merge pull request #(\d+)\b/.exec(first);
  return m ? `#${m[1]}` : null;
}

/** The first line of a commit message. */
export function firstLine(message: string): string {
  return (message.split("\n", 1)[0] ?? "").trim();
}

/** Who wrote the commit: the name, else the part of the email before the @, else "someone". */
export function suspectAuthor(s: Pick<Suspect, "author_name" | "author_email">): string {
  if (s.author_name.trim()) return s.author_name.trim();
  const local = s.author_email.split("@", 1)[0]?.trim();
  return local || "someone";
}

/** The file and line to show: the repository path when known (it is shorter and stable), else the frame's path. */
export function suspectLocation(s: Pick<Suspect, "commit_path" | "path" | "line">): string {
  const file = s.commit_path || s.path;
  return s.line > 0 ? `${file}:${s.line}` : file;
}

/** "#412 by dana · inventory/reserve.py:88": the pull request (else the short sha), the author and the frame. */
export function suspectHeadline(s: Suspect): string {
  const ref = pullRequestOf(s.message) ?? s.short_sha;
  return `${ref} by ${suspectAuthor(s)} · ${suspectLocation(s)}`;
}

/** Why this commit is the suspect, in one sentence. */
export function suspectReason(s: Pick<Suspect, "source" | "release_version" | "line" | "commit_path" | "path">): string {
  const where = s.release_version ? ` in ${s.release_version}` : "";
  if (s.source === "blame") return `GitHub blame: this commit last changed line ${s.line} of ${s.commit_path || s.path}${where}.`;
  return `This commit changed the file of the top app frame${where}.`;
}

/** "Suspect for 2 issues" for a commit row of a release. */
export function suspectCount(n: number): string | null {
  if (n <= 0) return null;
  return `Suspect for ${n} ${n === 1 ? "issue" : "issues"}`;
}

/** The sentence a failed "Not the cause" shows. */
export function dismissError(code: string | undefined): string {
  switch (code) {
    case "forbidden":
      return "Only editors and admins can do this.";
    case "not_found":
      return "This commit is no longer the suspect. Reload the page.";
    case "conflict":
      return "The suspect changed. Reload the page.";
    default:
      return "Couldn’t dismiss the suspect commit. Try again.";
  }
}

/**
 * The source line a Python traceback prints under the frame `path:line`, from a sample's stack trace;
 * null when the trace does not carry it (Java and JavaScript stacks never do).
 */
export function frameSource(stack: string | undefined, path: string, line: number): string | null {
  if (!stack || !path || line <= 0) return null;
  const lines = stack.split("\n");
  const marker = `File "${path}", line ${line},`;
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i]?.includes(marker)) continue;
    const next = lines[i + 1]?.trim() ?? "";
    // The next frame or the exception line is not source.
    if (next === "" || next.startsWith("File \"") || /^[A-Za-z_][\w.]*(Error|Exception|Warning|Exit|Interrupt)\b/.test(next)) return null;
    return next;
  }
  return null;
}
