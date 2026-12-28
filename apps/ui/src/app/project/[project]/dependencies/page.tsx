import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { PageHeader } from "@/components/page-header";
import { getContext } from "@/lib/auth/server";
import { PATH_HEADER, returnPath } from "@/lib/project-redirect";
import { findProject } from "@/lib/scope";

export const metadata: Metadata = { title: "Dependencies" };

// What the project's requests call. Only the page's frame for now: the content comes with task
// 04-trace-dependencies.
export default async function DependenciesPage({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const context = await getContext(returnPath((await headers()).get(PATH_HEADER), project));
  if (!findProject(context, project)) notFound();
  return (
    <AppShell context={context} project={project} view="dependencies">
      <div className="page">
        <PageHeader title="Dependencies" />
      </div>
    </AppShell>
  );
}
