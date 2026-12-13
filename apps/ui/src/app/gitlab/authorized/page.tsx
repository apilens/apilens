import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/server";
import { identity, isApiError } from "@/lib/identity";
import { parseGitLabAuthorized } from "@/lib/repository-connection";
import { orgHref } from "@/lib/routes";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

const HERE = "/gitlab/authorized";

// Where GitLab sends an organization admin after they authorized the organization's OAuth
// application (its registered redirect URI): it carries the code and the `state` of the authorize
// URL, whose first part is the organization's slug. The connection is made here, then the admin
// lands on the organization's Repositories page, with `?error=<code>` when it could not be made.
export default async function GitLabAuthorizedPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const search = await searchParams;
  const authorized = parseGitLabAuthorized(search.code, search.state);
  if (!authorized) {
    const org = typeof search.state === "string" ? search.state.split(".")[0] : "";
    // The admin denied the application on GitLab: back to the page, saying so.
    if (search.error === "access_denied" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(org)) redirect(`${orgHref(org, "repositories")}?error=access_denied`);
    redirect("/");
  }
  const next = `${HERE}?code=${encodeURIComponent(authorized.code)}&state=${encodeURIComponent(authorized.state)}`;
  const session = await getSession();
  let error: string | null = null;
  try {
    await session.call((o) => identity().connectGitLab(authorized.org, authorized.code, authorized.state, o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (!isApiError(err)) throw err;
    error = err.code;
  }
  redirect(error ? `${orgHref(authorized.org, "repositories")}?error=${encodeURIComponent(error)}` : orgHref(authorized.org, "repositories"));
}
