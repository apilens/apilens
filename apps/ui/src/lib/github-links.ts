// GitHub links for a request's release and commit (Explore's Release and Commit columns, their ⋯
// menus and the request panel): from the project's repository link, when it is a GitHub repository.
// Pure; safe in Client Components.

/** A GitHub repository: its owner and name. */
export interface GitHubRepo {
  owner: string;
  repo: string;
}

// An owner (user or organization) and a repository name as GitHub allows them.
const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const NAME = "[A-Za-z0-9._-]{1,100}";
const HTTPS_RE = new RegExp(`^https?://(?:www\\.)?github\\.com/(${OWNER})/(${NAME}?)(?:\\.git)?/*$`, "i");
const SSH_RE = new RegExp(`^(?:ssh://)?git@github\\.com[:/](${OWNER})/(${NAME}?)(?:\\.git)?/*$`, "i");
const SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * The GitHub repository a link names: `https://github.com/o/r`, with or without `.git` or a
 * trailing slash, or `git@github.com:o/r.git`; null for any other host, a deeper path or none.
 */
export function githubRepo(url: string | null | undefined): GitHubRepo | null {
  const u = (url ?? "").trim();
  const m = HTTPS_RE.exec(u) ?? SSH_RE.exec(u);
  if (!m) return null;
  const repo = m[2];
  if (repo === "." || repo === "..") return null;
  return { owner: m[1], repo };
}

/** Whether a value reads as a commit id: 7 to 40 hex digits. */
export const looksLikeSha = (v: string | null | undefined) => SHA_RE.test((v ?? "").trim());

const base = (r: GitHubRepo) => `https://github.com/${r.owner}/${r.repo}`;

/** A commit's page on GitHub, or null without a repository or a commit. */
export function githubCommitUrl(repo: GitHubRepo | null, commit: string | null | undefined): string | null {
  const c = (commit ?? "").trim();
  return repo && c ? `${base(repo)}/commit/${encodeURIComponent(c)}` : null;
}

/**
 * A release's page on GitHub: the commit's page when the release is a commit id (many apps report
 * their sha as the release), else the tag's release page; null without a repository or a release.
 */
export function githubReleaseUrl(repo: GitHubRepo | null, release: string | null | undefined): string | null {
  const r = (release ?? "").trim();
  if (!repo || !r) return null;
  if (looksLikeSha(r)) return githubCommitUrl(repo, r);
  return `${base(repo)}/releases/tag/${encodeURIComponent(r)}`;
}

/** The GitHub link of a request's release or commit value. */
export const githubUrlOf = (repo: GitHubRepo | null, field: "release" | "commit", value: string | null | undefined) =>
  field === "commit" ? githubCommitUrl(repo, value) : githubReleaseUrl(repo, value);
