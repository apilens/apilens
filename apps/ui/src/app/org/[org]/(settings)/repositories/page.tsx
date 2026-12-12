import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { OrgRepositories } from "@/components/org-settings/repositories";
import { getContext, getSession } from "@/lib/auth/server";
import { ORG_SETTINGS } from "@/lib/data";
import { type RepositoryConnectionState, identity, isApiError } from "@/lib/identity";
import { canManageRepositories, repositoryError } from "@/lib/repository-connection";
import { orgHref } from "@/lib/routes";
import { findOrg } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

export const metadata: Metadata = { title: `Repositories · ${ORG_SETTINGS.label}` };

/** `GET /orgs/{slug}/repository-connection`: the App's state and the organization's connection. */
async function loadState(slug: string, next: string): Promise<RepositoryConnectionState> {
  const session = await getSession();
  try {
    return await session.call((o) => identity().getRepositoryConnection(slug, o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err) && err.status === 404) notFound();
    throw err;
  }
}

// Organization scope: the Repository connection. Owners and admins read and change it, so the
// API is not asked for anyone else; they see why instead. `error` is what `/github/installed`
// sends back when connecting failed.
export default async function OrgRepositoriesPage({
  params,
  searchParams,
}: {
  params: Promise<{ org: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { org: slug } = await params;
  const { error } = await searchParams;
  const next = orgHref(slug, "repositories");
  const context = await getContext(next);
  const org = findOrg(context, slug);
  if (!org) notFound();
  const state = canManageRepositories(org.role) ? await loadState(slug, next) : null;
  return (
    <OrgRepositories
      org={{ slug: org.slug, name: org.name, role: org.role }}
      state={state}
      instanceAdmin={context.instance_admin === true}
      notice={typeof error === "string" ? repositoryError(error) : null}
    />
  );
}
