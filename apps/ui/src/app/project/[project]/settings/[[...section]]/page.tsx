import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { movedKeysHref } from "@/lib/access";
import { KEYS_SECTION, keysPath } from "@/lib/api-keys";
import { getProjectContext } from "@/lib/auth/server";
import { PROJECT_SETTINGS } from "@/lib/data";
import type { SearchParams } from "@/lib/pagination";
import { movedSection, projectSection, projectSectionHref, projectSectionTitle } from "@/lib/project-settings";
import { findProject } from "@/lib/scope";
import { SECTION_CONTENT } from "../sections";
import type { SectionContext } from "../sections/types";
import { projectHref } from "@/lib/routes";

type Params = { project: string; section?: string[] };

/** API keys moved to Access › API keys (#801); their old path redirects there for good. */
const isKeys = (section: string[] | undefined) => section?.length === 1 && section[0] === KEYS_SECTION;

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { section } = await params;
  const found = projectSection(section);
  return { title: found ? projectSectionTitle(found) : PROJECT_SETTINGS.label };
}

// The page looks the section up: its content comes from `sections/<slug>.tsx` via the registry
// (`sections/index.ts`). A section that was folded into another one redirects there.
export default async function SettingsPage({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<SearchParams> }) {
  const { project, section } = await params;
  if (isKeys(section)) permanentRedirect(movedKeysHref(keysPath(project), await searchParams));
  const moved = movedSection(section);
  if (moved) permanentRedirect(`${movedKeysHref(projectSectionHref(project, moved), await searchParams)}${moved.hash ? `#${moved.hash}` : ""}`);
  const found = projectSection(section);
  if (!found) notFound();
  const next = `${projectHref(project, "settings")}${section?.[0] ? `/${section[0]}` : ""}`;
  const context = await getProjectContext(project);
  const scoped = findProject(context, project);
  if (!scoped) notFound();
  const ctx: SectionContext = { project, projectName: scoped.project.name, context, search: await searchParams, next };

  // The shell and the section menu come from `../layout.tsx` (#1051); this is the content pane.
  return await SECTION_CONTENT[found.slug](ctx);
}
