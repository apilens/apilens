// Issues know releases (ADR 0026): the first and last release an Issue was seen in, how it was
// resolved (now, in the next release, in a release, in a commit) and the release that brought it
// back. Pure helpers for the Issue page and the Errors list, unit-tested in issue-releases.test.ts.
import type { IssueDetail, IssueSummary } from "./identity";
import { projectHref } from "./routes";

export const ISSUE_RESOLUTIONS = ["now", "next_release", "in_release", "in_commit"] as const;
/** How a person resolves an Issue; `none` on the wire means not resolved (or resolved before resolutions existed). */
export type IssueResolution = (typeof ISSUE_RESOLUTIONS)[number];

/** What set-issue-status takes besides `resolved`: the resolution and its release or commit. */
export interface ResolveChoice {
  resolution: IssueResolution;
  release?: string;
  commit?: string;
}

type Releases = Pick<IssueSummary, "status" | "regressed" | "first_release" | "last_release" | "resolution" | "resolved_in_release" | "resolved_in_commit" | "regressed_in_release" | "release_ids">;

const SHA = /^[0-9a-f]{4,64}$/;

/** A commit sha or its prefix as a person types it: 4 to 64 hex digits, any case, spaces trimmed. Null when it is not one. */
export function commitSha(input: string): string | null {
  const sha = input.trim().toLowerCase();
  return SHA.test(sha) ? sha : null;
}

/** A short sha for reading: the first 7 digits. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** A release's page. */
export function releaseHref(project: string, id: string): string {
  return projectHref(project, "releases", encodeURIComponent(id));
}

/** A version the Issue names, with its release page when the release is still one of the app's. */
export function releaseLink(project: string, issue: Pick<IssueSummary, "release_ids">, version: string | null | undefined): { version: string; href: string | null } | null {
  if (!version) return null;
  const id = issue.release_ids?.[version];
  return { version, href: id ? releaseHref(project, id) : null };
}

/** The resolve menu's items, in the order the menu shows them; "In current release" needs a release to name. */
export function resolveOptions(current: string | null | undefined): { resolution: IssueResolution; label: string; disabled: boolean }[] {
  return [
    { resolution: "now", label: "Resolve now", disabled: false },
    { resolution: "next_release", label: "In next release", disabled: false },
    { resolution: "in_release", label: current ? `In current release ${current}` : "In current release", disabled: !current },
    { resolution: "in_commit", label: "In a commit…", disabled: false },
  ];
}

/** The menu's note on release order: what "next release" means for this app and where to change the order. */
export function releaseOrderNote(ordering: IssueDetail["release_ordering"], current: string | null | undefined): string {
  const by = ordering === "semver" ? "by version number" : "by time";
  const change = "Change the order in Project settings › Releases.";
  if (!current) return `This app has no releases yet, so "next release" is the first one seen. ${change}`;
  return `"Next release" is the one after ${current} ${by}. ${change}`;
}

/**
 * How a resolved Issue was resolved, as a sentence: `Resolved in next release (after v2.41.1)`,
 * `Resolved in v2.41.1`, `Resolved in commit a41c9e2 (shipped in v2.42.0)`. Null when it is not
 * resolved or was resolved plainly (now, or before resolutions existed).
 */
export function resolutionText(i: Releases): string | null {
  if (i.status !== "resolved") return null;
  const release = i.resolved_in_release ?? null;
  switch (i.resolution) {
    case "next_release":
      return release ? `Resolved in next release (after ${release})` : "Resolved in next release";
    case "in_release":
      return release ? `Resolved in ${release}` : "Resolved in a release";
    case "in_commit": {
      const sha = shortSha(i.resolved_in_commit ?? "");
      return release ? `Resolved in commit ${sha} (shipped in ${release})` : `Resolved in commit ${sha}, waiting for a release with it`;
    }
    default:
      return null;
  }
}

/** `Regressed in v2.42.0` while an Issue is regressed by an occurrence in a release; null otherwise. */
export function regressionText(i: Releases): string | null {
  if (!i.regressed || i.status === "resolved" || !i.regressed_in_release) return null;
  return `Regressed in ${i.regressed_in_release}`;
}

/** The list's short note of a release resolution: `Next release`, `In v2.41.1`, `In commit a41c9e2`; null for none. */
export function resolutionShort(i: Releases): string | null {
  if (i.status !== "resolved") return null;
  switch (i.resolution) {
    case "next_release":
      return i.resolved_in_release ? `Next release after ${i.resolved_in_release}` : "Next release";
    case "in_release":
      return i.resolved_in_release ? `In ${i.resolved_in_release}` : null;
    case "in_commit":
      return `In commit ${shortSha(i.resolved_in_commit ?? "")}`;
    default:
      return null;
  }
}

/** Checks a resolve choice before it is sent: the sentence to show, or null when it is fine. */
export function resolveChoiceError(c: ResolveChoice): string | null {
  if (!(ISSUE_RESOLUTIONS as readonly string[]).includes(c.resolution)) return "Pick how to resolve the issue.";
  if (c.resolution === "in_commit" && commitSha(c.commit ?? "") === null) return "Enter a commit sha: 4 to 64 hex digits.";
  if (c.release !== undefined && (c.resolution !== "in_release" || c.release.trim() === "" || c.release.length > 128)) return "Pick a release of this app.";
  return null;
}
