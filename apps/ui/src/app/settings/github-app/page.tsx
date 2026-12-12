import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { GitHubAppSettings } from "@/components/account-settings/github-app";
import { getContext, getSession } from "@/lib/auth/server";
import { type GitHubApp, identity, isApiError } from "@/lib/identity";
import { repositoryError } from "@/lib/repository-connection";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

export const metadata: Metadata = { title: "GitHub App · Account settings" };

const PATH = "/settings/github-app";

type Search = { code?: string; state?: string; error?: string };

// The install's own GitHub App, created through GitHub's manifest flow. Hidden (404) unless the
// signed-in user's email is in `identity.instance_admins`. GitHub redirects back here with
// `?code&state` after the admin confirms the App; it is finished server-side and the page reloads
// without them, or with `?error=<code>` when it could not be.
export default async function GitHubAppPage({ searchParams }: { searchParams: Promise<Search> }) {
  const { code, state, error } = await searchParams;
  const context = await getContext(PATH);
  if (context.instance_admin !== true) notFound();
  const session = await getSession();
  if (typeof code === "string" && typeof state === "string") {
    let failed: string | null = null;
    try {
      await session.call((o) => identity().createGitHubApp(code, state, o));
    } catch (err) {
      if (isSessionExpired(err)) redirectToRefresh(PATH);
      if (!isApiError(err)) throw err;
      failed = err.code;
    }
    redirect(failed ? `${PATH}?error=${encodeURIComponent(failed)}` : PATH);
  }
  let app: GitHubApp;
  try {
    app = await session.call((o) => identity().getGitHubApp(o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(PATH);
    throw err;
  }
  return <GitHubAppSettings app={app} notice={typeof error === "string" ? repositoryError(error) : null} />;
}
