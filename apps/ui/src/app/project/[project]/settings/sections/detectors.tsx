import { DetectorsSettings } from "@/components/alerts/detectors";
import { ComingSoonCard } from "@/components/coming-soon/coming-soon";
import { getSession } from "@/lib/auth/server";
import { type DetectorSetting, identity, isApiError } from "@/lib/identity";
import { released } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

/** `GET /projects/{slug}/detectors`, or null when the API could not answer or the section is not released. */
export async function load({ project, context, next }: SectionContext): Promise<DetectorSetting[] | null> {
  if (!released(context, "detectors")) return null;
  const session = await getSession();
  try {
    return (await session.call((o) => identity().listDetectors(project, o))).detectors ?? [];
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return null;
    throw err;
  }
}

export function render(detectors: DetectorSetting[] | null, { project, context }: SectionContext) {
  if (!released(context, "detectors")) {
    return (
      <div className="page page--measure cs-soon cs-soon--section">
        <ComingSoonCard
          project={project}
          heading="h2"
          title="Detectors"
          blurb="Built-in checks that watch your traffic and open an Incident when something breaks, with no rule to write."
        />
      </div>
    );
  }
  return <DetectorsSettings project={project} detectors={detectors} />;
}
