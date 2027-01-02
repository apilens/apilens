import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { SectionMenu } from "@/components/shell/section-menu";
import { getProjectContext } from "@/lib/auth/server";
import { findProject } from "@/lib/scope";
import { accessMenu } from "@/lib/section-menus";

// Access's shell and secondary sidebar (#1051): Members, API keys and Activity. Rendered here, not
// by the page, so both stay mounted between them. A project the user cannot see renders the page
// alone, which answers 404.
export default async function AccessLayout({ children, params }: { children: ReactNode; params: Promise<{ project: string }> }) {
  const { project } = await params;
  const context = await getProjectContext(project);
  if (!findProject(context, project)) return children;
  return (
    <AppShell context={context} project={project} view="access" menu={<SectionMenu {...accessMenu(project, context.capabilities)} />}>
      {children}
    </AppShell>
  );
}
