import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth/server";
import { identity, isApiError } from "@/lib/identity";
import { parseInstalled } from "@/lib/repository-connection";
import { orgHref } from "@/lib/routes";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

const HERE = "/github/installed";

// Where GitHub sends an organization admin after installing the APILens App and authorizing it as
// their GitHub user (the manifest's callback URL): it carries the installation id, the user
// authorization's `code` and the `state` of the install link, whose first part is the
// organization's slug. The connection is made here, then the admin lands on the
// organization's Repositories page, with `?error=<code>` when it could not be made.
export default async function GitHubInstalledPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const search = await searchParams;
  const installed = parseInstalled(search.installation_id, search.code, search.state);
  if (!installed) redirect("/");
  const next = `${HERE}?installation_id=${installed.installationId}&code=${encodeURIComponent(installed.code)}&state=${encodeURIComponent(installed.state)}`;
  const session = await getSession();
  let error: string | null = null;
  try {
    await session.call((o) => identity().connectGitHub(installed.org, installed.installationId, installed.code, installed.state, o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (!isApiError(err)) throw err;
    error = err.code;
  }
  redirect(error ? `${orgHref(installed.org, "repositories")}?error=${encodeURIComponent(error)}` : orgHref(installed.org, "repositories"));
}
