import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { getContext } from "@/lib/auth/server";
import { releasesHref } from "@/lib/releases";
import { findProject } from "@/lib/scope";

// Releases (ADR 0026): the shell comes from here, so it stays put between the list and a release
// and while either loads (loading.tsx); the pages render the content pane only.
export default async function ReleasesLayout({ children, params }: { children: ReactNode; params: Promise<{ project: string }> }) {
  const { project } = await params;
  const context = await getContext(releasesHref(project));
  if (!findProject(context, project)) notFound();
  return (
    <AppShell context={context} project={project} view="releases">
      {children}
    </AppShell>
  );
}
