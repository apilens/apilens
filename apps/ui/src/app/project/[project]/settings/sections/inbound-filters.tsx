import { InboundFiltersSettings } from "@/components/project-settings/inbound-filters";
import { getSession } from "@/lib/auth/server";
import { type InboundFilters, identity, isApiError } from "@/lib/identity";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

/** `GET /projects/{slug}/inbound-filters`, or null when the API could not answer. */
export async function load({ project, next }: SectionContext): Promise<InboundFilters | null> {
  const session = await getSession();
  try {
    return await session.call((o) => identity().getInboundFilters(project, o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return null;
    throw err;
  }
}

export function render(filters: InboundFilters | null, { project }: SectionContext) {
  return <InboundFiltersSettings project={project} filters={filters} />;
}
