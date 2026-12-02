import { ComingSoonCard } from "@/components/coming-soon/coming-soon";
import { PageHeader } from "@/components/page-header";
import { PROJECT_SETTINGS } from "@/lib/data";
import type { SectionContext } from "./types";

/** Alerts aren't open yet (Incidents is coming soon too): nothing to read. */
export async function load(_: SectionContext): Promise<null> {
  return null;
}

export function render(_: null, { project }: SectionContext) {
  // The same header as every other section: this one had none, so the page carried no h1 at all
  // and its headings began at h2. The card does not repeat the name the header just gave.
  return (
    <div className="page page--measure cs-soon cs-soon--section">
      <PageHeader title={PROJECT_SETTINGS.label} lead={PROJECT_SETTINGS.lead} section="Alert channels" className="os-head" />
      <ComingSoonCard
        project={project}
        heading="none"
        title="Alert channels"
        blurb="Where alert notifications go: email, Slack, Microsoft Teams and webhooks, with a test send for each."
      />
    </div>
  );
}
