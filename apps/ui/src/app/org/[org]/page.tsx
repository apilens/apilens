import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { OrgProjects } from "@/components/org/projects";
import { getContext } from "@/lib/auth/server";
import { homeView } from "@/lib/landing";
import { orgHref } from "@/lib/routes";
import { ORG_SLUG } from "@/lib/org-slug";
import { findOrg } from "@/lib/scope";

export const metadata: Metadata = { title: "Projects" };

// Organization scope's home (Supabase's `/org/<slug>`): the organization's projects.
export default async function OrgProjectsPage({ params, searchParams }: { params: Promise<{ org: string }>; searchParams: Promise<{ deleted?: string | string[] }> }) {
  const { org: slug } = await params;
  // `?deleted=<slug>`: another organization's danger zone landed here. Only a slug is shown, so the
  // query cannot put a sentence of its own on the page.
  const { deleted } = await searchParams;
  const context = await getContext(orgHref(slug));
  const org = findOrg(context, slug);
  if (!org) notFound();
  return (
    <AppShell context={context} org={slug} view="projects">
      <OrgProjects org={org} view={homeView(context)} deleted={typeof deleted === "string" && ORG_SLUG.test(deleted) ? deleted : null} />
    </AppShell>
  );
}
