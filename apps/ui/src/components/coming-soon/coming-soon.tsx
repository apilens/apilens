import { notFound } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { getContext } from "@/lib/auth/server";
import { projectHref } from "@/lib/routes";
import { findProject } from "@/lib/scope";
import "./coming-soon.css";

/**
 * A project section that isn't open yet: the shell with its nav item active, and a short note on
 * what the section will hold, with the pages that already answer part of it.
 */
export async function ComingSoonPage({ project, view, title, blurb }: { project: string; view: string; title: string; blurb: string }) {
  const context = await getContext(projectHref(project, view));
  if (!findProject(context, project)) notFound();
  return (
    <AppShell context={context} project={project} view={view}>
      <div className="page cs-soon">
        <ComingSoonCard project={project} title={title} blurb={blurb} />
      </div>
    </AppShell>
  );
}

/**
 * The Coming soon card alone, for a page or a settings section: the tag, the name, what it will
 * hold. `heading` is "none" where the page already names the section in its own header, so the
 * card does not say the same words twice; the card is then labelled by `title` directly.
 */
export function ComingSoonCard({ project, title, blurb, heading = "h1" }: { project: string; title: string; blurb: string; heading?: "h1" | "h2" | "none" }) {
  const H = heading === "none" ? null : heading;
  return (
    <section className="cs-soon__card" {...(H ? { "aria-labelledby": "cs-soon-title" } : { "aria-label": title })}>
      <span className="ah-badge ah-badge--accent ah-badge--md">Coming soon</span>
      {H ? <H id="cs-soon-title">{title}</H> : null}
      <p>{blurb}</p>
      <p className="cs-soon__meanwhile">
        Meanwhile, <a href={projectHref(project, "traffic")}>Traffic</a> and <a href={projectHref(project, "explore")}>Explore</a> show every request, its status and
        response time.
      </p>
    </section>
  );
}
