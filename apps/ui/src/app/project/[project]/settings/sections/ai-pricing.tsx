import { AiPricing, type AiPricingLoad } from "@/components/project-settings/ai-pricing";
import { getSession } from "@/lib/auth/server";
import { identity, isApiError } from "@/lib/identity";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/**
 * `GET /projects/{slug}/ai/price-overrides` (null when the API could not answer), and the model a
 * "Set price" link named (`?provider=&model=`), which opens the add form on it.
 */
export async function load({ project, search, next }: SectionContext): Promise<AiPricingLoad> {
  const session = await getSession();
  const prefill = { provider: one(search.provider).slice(0, 64), model: one(search.model).slice(0, 256) };
  try {
    const got = await session.call((o) => identity().listPriceOverrides(project, o));
    return { overrides: got.overrides ?? [], prefill };
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return { overrides: null, prefill };
    throw err;
  }
}

export function render(data: AiPricingLoad, { project }: SectionContext) {
  return <AiPricing project={project} load={data} />;
}
