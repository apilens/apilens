// Per-request auth loaders for Server Components (#308). Both are wrapped in React `cache()`, so
// a page, its `generateMetadata` and anything else rendered in the same request share one
// session read and one `GET /users/me/context` call.
import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { identity, type UserContext } from "../identity";
import { PATH_HEADER, returnPath } from "../project-redirect";
import { requiredSetupRedirect } from "../two-factor-required";
import { type ServerSession, componentSession, isSessionExpired, redirectToRefresh } from "../server-session";

/** The read-only session of this request (see `componentSession`). */
export const getSession = cache((): Promise<ServerSession> => componentSession());

/**
 * The signed-in user's orgs, projects and roles. `next` is the page's own path: when the
 * session is missing or its access token is no longer usable here, the browser goes through the
 * refresh route and comes back to it (or lands on sign-in when the session is over). A session
 * an organization restricts to setting up two-factor authentication goes to the required setup
 * first (`requiredSetupRedirect`), whatever page asked.
 */
export const getContext = cache(async (next: string): Promise<UserContext> => {
  const session = await getSession();
  if (!session.payload) redirectToRefresh(next);
  let ctx: UserContext;
  try {
    ctx = await session.call((o) => identity().context(o));
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    throw err;
  }
  const setup = requiredSetupRedirect(ctx, next);
  if (setup) redirect(setup);
  return ctx;
});

/**
 * `getContext` for the project's layouts and pages. All of them return to the request's own
 * address, query included, so one request makes one context call whatever its URL.
 */
export async function getProjectContext(project: string): Promise<UserContext> {
  return getContext(returnPath((await headers()).get(PATH_HEADER), project));
}
