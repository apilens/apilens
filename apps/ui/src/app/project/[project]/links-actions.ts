"use server";

// Server Actions of external links (Incidents ticket 24): paste a URL onto an Incident or an Issue,
// or remove one, as the signed-in user. Each re-checks its input (a Server Action is a public POST
// endpoint) and answers a sentence to show, never a raw error. Authorization is the API's
// (`project#respond_incidents`); the UI only hides what the user can't do.
import { isProjectSlug } from "@/lib/api-keys";
import { identity, isApiError } from "@/lib/identity";
import { type ServerSession, withActionSession } from "@/lib/server-session";

export type LinkResult = { ok: true } | { ok: false; error: string };

/** The Incident or Issue a link hangs on. */
export type LinkTarget = { kind: "incident"; ref: number } | { kind: "issue"; id: string };

const FAILED: Record<string, string> = {
  invalid_request: "That link wasn’t accepted. Use a full http or https address.",
  forbidden: "Only people who can respond to incidents can change links.",
  not_found: "We couldn’t find that.",
};
const failure = (code: string) => FAILED[code] ?? "We couldn’t do that just now. Try again.";

function targetOf(v: unknown): LinkTarget | null {
  if (typeof v !== "object" || v === null) return null;
  const t = v as Record<string, unknown>;
  if (t.kind === "incident" && typeof t.ref === "number" && Number.isInteger(t.ref) && t.ref > 0) return { kind: "incident", ref: t.ref };
  if (t.kind === "issue" && typeof t.id === "string" && /^[0-9a-f-]{36}$/i.test(t.id)) return { kind: "issue", id: t.id };
  return null;
}

async function run(project: unknown, target: unknown, fn: (s: ServerSession, project: string, target: LinkTarget) => Promise<unknown>): Promise<LinkResult> {
  const t = targetOf(target);
  if (!isProjectSlug(project) || !t) return { ok: false, error: failure("not_found") };
  return withActionSession(async (session) => {
    try {
      await fn(session, project, t);
      return { ok: true };
    } catch (err) {
      if (!isApiError(err)) throw err;
      return { ok: false, error: failure(err.code) };
    }
  });
}

export async function addExternalLink(project: unknown, target: unknown, url: unknown, title: unknown): Promise<LinkResult> {
  const address = typeof url === "string" ? url.trim() : "";
  const label = typeof title === "string" ? title.trim() : "";
  if (!address || address.length > 2048 || label.length > 200) return { ok: false, error: failure("invalid_request") };
  const link = { url: address, title: label };
  return run(project, target, (s, p, t) =>
    s.call((o) => (t.kind === "incident" ? identity().addIncidentLink(p, t.ref, link, o) : identity().addIssueLink(p, t.id, link, o))),
  );
}

export async function removeExternalLink(project: unknown, target: unknown, linkId: unknown): Promise<LinkResult> {
  if (typeof linkId !== "string" || !/^[0-9a-f-]{36}$/i.test(linkId)) return { ok: false, error: failure("not_found") };
  return run(project, target, (s, p, t) =>
    s.call((o) => (t.kind === "incident" ? identity().removeIncidentLink(p, t.ref, linkId, o) : identity().removeIssueLink(p, t.id, linkId, o))),
  );
}
