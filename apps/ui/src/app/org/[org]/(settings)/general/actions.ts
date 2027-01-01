"use server";

// Server Actions of Organization settings › General (#347). Each one re-checks its input (a
// Server Action is a public POST endpoint), calls the API as the signed-in user and answers a
// sentence to show, never a raw error. Authorization is the API's: `PATCH` needs owner or admin,
// `DELETE` needs owner.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { type Org, type UpdateOrgRequest, identity, isApiError } from "@/lib/identity";
import { checkDomains, checkOrgName, deleteConfirmed, orgSettingsError } from "@/lib/org-settings";
import { orgHref } from "@/lib/routes";
import { type ServerSession, withActionSession } from "@/lib/server-session";

export type OrgActionResult = { ok: true; org: Org } | { ok: false; error: string; code?: string };

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Where someone lands when the organization they were in is gone. */
const NO_ORG_PATH = "/onboarding/welcome";

function failed(err: unknown): OrgActionResult {
  if (!isApiError(err)) throw err;
  return { ok: false, error: orgSettingsError(err.code), code: err.code };
}

async function patch(slug: string, body: UpdateOrgRequest): Promise<OrgActionResult> {
  return withActionSession(async (session) => {
    try {
      const org = await session.call((o) => identity().updateOrg(slug, body, o));
      // The name also shows in the sidebar and the scope switcher.
      revalidatePath("/", "layout");
      return { ok: true, org };
    } catch (err) {
      return failed(err);
    }
  });
}

/** Renames the organization. */
export async function saveOrgName(slug: string, name: string): Promise<OrgActionResult> {
  if (typeof slug !== "string" || !SLUG.test(slug)) return { ok: false, error: orgSettingsError("not_found") };
  const checked = checkOrgName(typeof name === "string" ? name : "");
  if (!checked.ok) return { ok: false, error: checked.error };
  return patch(slug, { name: checked.name });
}

/** Replaces the organization's email domains; new ones start unverified. */
export async function saveOrgDomains(slug: string, domains: string[]): Promise<OrgActionResult> {
  if (typeof slug !== "string" || !SLUG.test(slug)) return { ok: false, error: orgSettingsError("not_found") };
  const checked = checkDomains(domains);
  if (!checked.ok) return { ok: false, error: checked.error };
  // Joining by domain needs at least one domain to match.
  return patch(slug, { allowed_domains: checked.domains });
}

/** Checks the domain's DNS TXT record and marks it verified when it is there. */
export async function verifyOrgDomain(slug: string, domain: string): Promise<OrgActionResult> {
  if (typeof slug !== "string" || !SLUG.test(slug)) return { ok: false, error: orgSettingsError("not_found") };
  const checked = checkDomains([domain]);
  if (!checked.ok || checked.domains.length !== 1) return { ok: false, error: checked.ok ? "Enter a domain like acme.com." : checked.error };
  return withActionSession(async (session) => {
    try {
      const org = await session.call((o) => identity().verifyOrgDomain(slug, checked.domains[0], o));
      return { ok: true, org };
    } catch (err) {
      return failed(err);
    }
  });
}

async function landingAfterDelete(session: ServerSession, deleted: string): Promise<string> {
  // `?deleted=<slug>` so the landing says what happened (DeletedOrgNotice).
  const notice = `?${new URLSearchParams({ deleted })}`;
  try {
    const context = await session.call((o) => identity().context(o));
    const next = context.orgs.find((org) => org.slug !== deleted);
    return `${next ? orgHref(next.slug) : NO_ORG_PATH}${notice}`;
  } catch (err) {
    if (!isApiError(err)) throw err;
    return `${NO_ORG_PATH}${notice}`;
  }
}

/**
 * Deletes the organization once `confirm` repeats its slug, then sends the browser to another
 * organization (or to joining one when none is left). Answers only on failure.
 */
export async function deleteOrganization(slug: string, confirm: string): Promise<OrgActionResult> {
  if (typeof slug !== "string" || !SLUG.test(slug)) return { ok: false, error: orgSettingsError("not_found") };
  if (typeof confirm !== "string" || !deleteConfirmed(slug, confirm)) {
    return { ok: false, error: `Type ${slug} to confirm.` };
  }
  const landing = await withActionSession(async (session): Promise<OrgActionResult | string> => {
    try {
      await session.call((o) => identity().deleteOrg(slug, o));
    } catch (err) {
      return failed(err);
    }
    revalidatePath("/", "layout");
    return landingAfterDelete(session, slug);
  });
  if (typeof landing !== "string") return landing;
  redirect(landing);
}
