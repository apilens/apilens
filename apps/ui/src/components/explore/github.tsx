"use client";

import { type ReactNode, createContext, useContext, useMemo } from "react";
import { type GitHubRepo, githubRepo, githubUrlOf } from "@/lib/github-links";
import type { FieldAction } from "./field-menu";

/**
 * The project's GitHub repository (its repository link, when that is a GitHub one), for the links
 * of a request's release and commit: the Release and Commit columns, their ⋯ menus and the request
 * panel. Null when the project has no repository link or it is not on GitHub.
 */
const Repo = createContext<GitHubRepo | null>(null);

/** Gives everything under it the GitHub repository of `url` (the project's `repository_url`). */
export function GitHubRepoProvider({ url, children }: { url: string | null | undefined; children: ReactNode }) {
  const repo = useMemo(() => githubRepo(url), [url]);
  return <Repo.Provider value={repo}>{children}</Repo.Provider>;
}

/** The GitHub link of a release or commit value, or null without a GitHub repository or a value. */
export function useGitHubUrl(field: "release" | "commit", value: string | null | undefined): string | null {
  return githubUrlOf(useContext(Repo), field, value);
}

/** GitHub's mark (the Octicons mark-github path), monochrome in the text colour. */
export function GitHubMark({ className = "gh-mark" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}

/** The ⋯ menu's "Open in GitHub" for a link, or nothing without one. */
export const githubAction = (href: string | null): FieldAction[] => (href ? [{ label: "Open in GitHub", href, external: true, iconNode: <GitHubMark className="cp-ic gh-mark" /> }] : []);

/**
 * A release or commit as the table and the panel show it: GitHub's mark before the value, both a
 * link to its page on GitHub (a new tab) when the project's repository is on GitHub, else the
 * plain value. A click on the link opens GitHub only, never the row under it.
 */
export function GitHubValue({ field, value, children }: { field: "release" | "commit"; value: string; children?: ReactNode }) {
  const href = useGitHubUrl(field, value);
  const text = children ?? value;
  if (!href) return <span title={value}>{text}</span>;
  return (
    <a
      className="gh-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open ${field} ${value} on GitHub`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <GitHubMark />
      <span className="gh-link__text">{text}</span>
    </a>
  );
}
