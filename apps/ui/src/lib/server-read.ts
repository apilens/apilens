// Server-side reads for the analytics pages (Consumers, AI): one read as the signed-in user, and a
// page of a server-paged list that lands on the last page when the reader is past the end.
import "server-only";
import { getSession } from "@/lib/auth/server";
import { type CallOptions, isApiError } from "@/lib/identity";
import { type PageState, clampPage, pageOffset } from "@/lib/pagination";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";

/** One read as the signed-in user: the answer, `null` when the API could not answer, `404` when it says not found. */
export async function read<T>(next: string, fn: (o: CallOptions & { accessToken: string }) => Promise<T>): Promise<T | null | 404> {
  const session = await getSession();
  try {
    return await session.call(fn);
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return err.code === "not_found" ? 404 : null;
    throw err;
  }
}

/**
 * Reads one page of a server-paged list. When the page is past the end (the total shrank while the
 * reader was on it, or a hand-edited URL), reads the last page instead, so the reader lands on the
 * new last page rather than an empty one; <Pagination> clamps its own page the same way.
 */
export async function readPage<T>(
  page: PageState,
  maxOffset: number,
  fetch: (offset: number) => Promise<T | null | 404>,
  count: (t: T) => { rows: number; total: number },
): Promise<T | null | 404> {
  // An offset the API would refuse is surely past the end: read the first page for the total.
  const offset = pageOffset(page);
  const got = await fetch(offset > maxOffset ? 0 : offset);
  if (got === null || got === 404) return got;
  const { rows, total } = count(got);
  const last = clampPage(page.page, total, page.per);
  if ((rows > 0 && offset <= maxOffset) || total === 0 || last === page.page) return got;
  return fetch(Math.min(maxOffset, pageOffset({ page: last, per: page.per })));
}

