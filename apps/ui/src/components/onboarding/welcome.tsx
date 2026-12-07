"use client";

import { unstable_rethrow, useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import { type CreateResult, type JoinResult, acceptInvitation, continueToOrganization, createOrganization } from "@/app/(auth)/onboarding/welcome/actions";
import { leaveFlow } from "@/lib/leave-flow";
import { invitePath } from "@/lib/onboarding-invite";
import { PROJECT_SLUG_CHECK_PATH, type SlugStatus, checkableSlug, createSlugChecker, offeredSuggestions, slugify } from "@/lib/org-slug";
import { roleLabel } from "@/lib/scope";
import { type WelcomeCard, firstProjectSlug, suggestedOrgName } from "@/lib/welcome";
import { DeletedOrgNotice } from "../org/deleted-org";
import { ObIcon, ObShell } from "./ob";
import "./welcome.css";

const FAILED = "Something went wrong. Try again in a moment.";

/** The line under an organization: that they are already in, or who invited them. */
function cardHint(card: WelcomeCard): string {
  if (card.kind === "member") return "You’re already a member";
  return `${card.invitedBy ? `Invited by ${card.invitedBy} · ` : ""}${roleLabel(card.role)}`;
}

const mark = (name: string, slug: string) => (name.trim()[0] ?? slug[0] ?? "?").toUpperCase();

/**
 * The organization step, after sign-in. One job per case, never all at once:
 *
 *   - Invited: the invitations. Joining is the primary action; "Create a new organization
 *     instead" stays as the quiet one.
 *   - Already a member of exactly one and nothing pending: there is no choice to make, so the
 *     cards go and the action continues into it.
 *   - Neither: name a new organization (created with its first project). The address follows the
 *     name and shows as one line under it, editable on demand.
 *
 * An invitation is the only way into an organization the user is not already in: verified-domain
 * join was removed. The user is already signed in, so the app's own top bar sits above this, and
 * the name is asked by the create-account form, not here. `cards` come in order from
 * `lib/welcome.ts`.
 */
export function Welcome({
  cards,
  user,
  name: initialName,
  host = "",
  owned = [],
  preferred = "",
  deletedOrg = null,
}: {
  cards: WelcomeCard[];
  /** The signed-in user, for the top bar's account menu. */
  user: { name: string | null; email: string };
  name: string;
  host?: string;
  owned?: string[];
  /** The organization already chosen (an invitation accepted at its link), picked to start with. */
  preferred?: string;
  /** The slug of the organization just deleted, when that was the last one. */
  deletedOrg?: string | null;
}) {
  const router = useRouter();
  // Always set: the page sends an account without a name to the name step first.
  const name = initialName;

  const invited = cards.some((c) => c.kind === "invitation");
  // Invited: only the invitations (and organizations already joined). Otherwise every offer.
  // Every card is now an invitation or a membership; there is no third kind to filter out.
  const offers = cards;
  const [creating, setCreating] = useState(offers.length === 0);
  const [picked, setPicked] = useState(offers.find((c) => c.slug === preferred)?.slug ?? offers[0]?.slug ?? "");
  // A card that went stale (accepted or revoked elsewhere) is gone from the reloaded list.
  const card = offers.find((c) => c.slug === picked) ?? offers[0];

  const [typedOrg, setTypedOrg] = useState("");
  const [orgEdited, setOrgEdited] = useState(false);
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [editingSlug, setEditingSlug] = useState(false);
  const [checked, setChecked] = useState<{ slug: string; status: SlugStatus } | null>(null);
  // The last taken answer's suggestions, kept so the user can switch between them after picking one.
  const [offered, setOffered] = useState<string[]>([]);
  const noteChecked = (slug: string, status: SlugStatus) => {
    setChecked({ slug, status });
    if (status.kind === "taken" && status.suggestions.length > 0) setOffered(status.suggestions);
  };
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, startBusy] = useTransition();

  const orgName = orgEdited ? typedOrg : suggestedOrgName(name);
  const address = slugEdited ? slug : slugify(orgName);
  const mine = owned.includes(address);

  // The first project: named after the organization's address until the user names it, and its own
  // address follows that name (or a suggestion picked after a taken one).
  const [typedProject, setTypedProject] = useState("");
  const [projectEdited, setProjectEdited] = useState(false);
  const [projectPick, setProjectPick] = useState<string | null>(null);
  const [projectChecked, setProjectChecked] = useState<{ slug: string; status: SlugStatus } | null>(null);
  const projectName = projectEdited ? typedProject : checkableSlug(address) ? firstProjectSlug(address) : "";
  const projectAddress = projectPick ?? slugify(projectName);

  const checker = useRef<ReturnType<typeof createSlugChecker> | null>(null);
  useEffect(() => {
    const c = createSlugChecker({ onResult: noteChecked });
    checker.current = c;
    return () => c.cancel();
  }, []);
  useEffect(() => {
    if (mine || !creating) checker.current?.cancel();
    else checker.current?.check(address);
  }, [address, mine, creating]);

  const projectChecker = useRef<ReturnType<typeof createSlugChecker> | null>(null);
  useEffect(() => {
    const c = createSlugChecker({ path: PROJECT_SLUG_CHECK_PATH, onResult: (s, st) => setProjectChecked({ slug: s, status: st }) });
    projectChecker.current = c;
    return () => c.cancel();
  }, []);
  useEffect(() => {
    if (!creating) projectChecker.current?.cancel();
    else projectChecker.current?.check(projectAddress);
  }, [projectAddress, creating]);

  const status: SlugStatus =
    checked?.slug === address ? checked.status : creating && checkableSlug(address) && !mine ? { kind: "checking" } : { kind: "idle" };
  const taken = status.kind === "taken";
  const freeAddresses = offeredSuggestions(offered, address, status);
  const longEnough = orgName.trim().length > 1;
  const noAddress = creating && longEnough && !checkableSlug(address);
  const projectStatus: SlugStatus =
    projectChecked?.slug === projectAddress ? projectChecked.status : creating && checkableSlug(projectAddress) ? { kind: "checking" } : { kind: "idle" };
  const projectTaken = projectStatus.kind === "taken";
  const projectReady = projectName.trim().length > 1 && checkableSlug(projectAddress) && (projectStatus.kind === "available" || projectStatus.kind === "unknown");
  const canCreate = longEnough && checkableSlug(address) && (mine || status.kind === "available" || status.kind === "unknown") && projectReady;
  const ready = creating ? canCreate : Boolean(card);
  // A taken or unusable address opens the address field, with the API's suggestions.
  const showSlug = editingSlug || taken || noAddress;

  const pickAddress = (s: string) => {
    setSlugEdited(true);
    setSlug(s);
  };

  /**
   * Whether the organization is a question at all. Someone who belongs to exactly one and has
   * nothing pending — an invitee who has just accepted — had it settled for them, so a radio
   * group of one plus "create another" offers a choice that isn't one.
   */
  // Settled only while not creating: the title, the form and the button must agree, or the
  // button reads "Create organization" over a screen that never asked for its name.
  const settled = !creating && cards.length === 1 && cards[0].kind === "member";

  const submit = () =>
    startBusy(async () => {
      setProblem(null);
      const guard = async <T,>(run: () => Promise<T>, failed: T): Promise<T> =>
        run().catch((err: unknown) => {
          unstable_rethrow(err);
          return failed;
        });

      const target = address;
      const result = await guard<JoinResult | CreateResult>(
        () =>
          creating || !card
            ? createOrganization(orgName, target, projectName, projectAddress)
            : card.kind === "invitation"
              ? acceptInvitation(card.id)
              : continueToOrganization(card.slug),
        { ok: false as const, error: FAILED },
      );
      if (result.ok) {
        // A new organization is empty: invite the team next, then land where the result says.
        leaveFlow("org" in result ? invitePath(result.org, result.href) : result.href);
        return;
      }
      if ("suggestions" in result) {
        // Taken between the check and the click: say so on the field, with the API's suggestions.
        noteChecked(target, { kind: "taken", suggestions: result.suggestions, raced: true });
        return;
      }
      setProblem(result.error);
      // An invitation that no longer stands: reload what is on offer.
      if (!creating) router.refresh();
    });

  const one = offers.length === 1 ? offers[0] : undefined;
  const title = settled
    ? `Welcome to ${cards[0].name}`
    : creating
      ? "Name your organization"
      : invited
        ? one
          ? `Join ${one.name}`
          : "Join your team"
        : "Choose an organization";
  const lead = settled
    ? "You’re in. Your team’s requests, traces and errors are waiting."
    : creating
      ? "It’s where your projects and your team live. You can invite people next."
      : invited
        ? one
          ? "Join to see the same requests, traces and errors as your team."
          : "You’ve been invited to these organizations. Pick one to start with."
        : "Pick the organization to continue with, or start your own.";
  const label = creating ? "Create organization" : card?.kind === "member" ? `Continue to ${card.name}` : `Join ${card?.name ?? ""}`;

  return (
    <ObShell
      user={user}
      busy={busy}
      title={title}
      lead={lead}
      actions={
        <>
          <button type="button" className={`ah-btn ah-btn--primary ah-btn--lg${busy ? " is-loading" : ""}`} disabled={!ready || busy} aria-busy={busy || undefined} onClick={submit}>
            {label}
          </button>
          {/* Joining is the suggested way in; starting a separate organization stays one click away. */}
          {offers.length > 0 ? (
            <button type="button" className="ah-btn ah-btn--ghost" onClick={() => setCreating((c) => !c)} disabled={busy}>
              {creating ? "Join your team instead" : "Create a new organization instead"}
            </button>
          ) : null}
        </>
      }
    >
      {deletedOrg ? <DeletedOrgNotice slug={deletedOrg} /> : null}
      {/* Settled: neither the picker nor the create form — just the action that continues in. */}
      {settled ? null : creating ? (
        <>
          <div className="ob-f">
            <label className="ob-l" htmlFor="wc-org">
              Organization name
            </label>
            <div className="ob-in">
              <input
                id="wc-org"
                autoComplete="organization"
                autoFocus
                maxLength={100}
                placeholder="Acme"
                value={orgName}
                onChange={(e) => {
                  setOrgEdited(true);
                  // A picked suggestion belonged to the old name: the address follows the name again.
                  if (offered.includes(slug)) setSlugEdited(false);
                  setTypedOrg(e.target.value);
                }}
              />
            </div>
          </div>

          {showSlug ? (
            <div className="ob-f">
              <label className="ob-l" htmlFor="wc-slug">
                Address
              </label>
              <div className={`ob-in${taken || noAddress ? " bad" : ""}`}>
                {host ? <span className="pre">{host}/org/</span> : null}
                <input id="wc-slug" value={address} onChange={(e) => pickAddress(slugify(e.target.value))} aria-invalid={taken || noAddress} aria-describedby="wc-slug-msg" />
              </div>
            </div>
          ) : null}
          {/* Only with something to say: an empty line here left a gap above the button. */}
          {noAddress || taken || checkableSlug(address) ? (
            <p id="wc-slug-msg" className="wc-addr" aria-live="polite">
              {noAddress ? (
                <span className="wc-bad">Enter an address: lower-case letters, digits and hyphens.</span>
              ) : taken ? (
                <span className="wc-bad">
                  {status.raced ? "Someone just took that address." : "That address is taken."}
                  {status.suggestions.length > 0 ? (
                    <>
                      {" "}
                      Try{" "}
                      {status.suggestions.map((s, i) => (
                        <Fragment key={s}>
                          {i > 0 ? ", " : null}
                          <button type="button" className="cp-link" onClick={() => pickAddress(s)}>
                            {s}
                          </button>
                        </Fragment>
                      ))}
                      .
                    </>
                  ) : null}
                </span>
              ) : checkableSlug(address) ? (
                <>
                  {showSlug ? null : (
                    <span className="wc-url">
                      {host}/org/<b>{address}</b>
                    </span>
                  )}
                  {mine || status.kind === "available" ? (
                    <span className="wc-ok">
                      <ObIcon name="done" />
                      {mine ? "Yours" : "Available"}
                    </span>
                  ) : status.kind === "checking" ? (
                    <span className="wc-muted">Checking…</span>
                  ) : null}
                  {showSlug ? null : (
                    <button type="button" className="cp-link" onClick={() => setEditingSlug(true)}>
                      Edit
                    </button>
                  )}
                  {freeAddresses.length > 0 ? (
                    <span className="cp-chips">
                      {freeAddresses.map((s) => (
                        <button key={s} type="button" className={`cp-chip${s === address ? " on" : ""}`} aria-pressed={s === address} onClick={() => pickAddress(s)}>
                          {s}
                        </button>
                      ))}
                    </span>
                  ) : null}
                </>
              ) : null}
            </p>
          ) : null}

          <div className="ob-f">
            <label className="ob-l" htmlFor="wc-project">
              Project name
            </label>
            <div className={`ob-in${projectTaken ? " bad" : ""}`}>
              <input
                id="wc-project"
                maxLength={100}
                placeholder="checkout-api"
                value={projectName}
                onChange={(e) => {
                  setProjectEdited(true);
                  setProjectPick(null);
                  setTypedProject(e.target.value);
                }}
                aria-invalid={projectTaken || undefined}
                aria-describedby="wc-project-msg"
              />
            </div>
          </div>
          {projectTaken || checkableSlug(projectAddress) ? (
            <p id="wc-project-msg" className="wc-addr" aria-live="polite">
              {projectTaken ? (
                <span className="wc-bad">
                  That project address is taken.
                  {projectStatus.suggestions.length > 0 ? (
                    <>
                      {" "}
                      Try{" "}
                      {projectStatus.suggestions.map((s, i) => (
                        <Fragment key={s}>
                          {i > 0 ? ", " : null}
                          <button type="button" className="cp-link" onClick={() => setProjectPick(s)}>
                            {s}
                          </button>
                        </Fragment>
                      ))}
                      .
                    </>
                  ) : null}
                </span>
              ) : (
                <>
                  <span className="wc-url wc-project-url">
                    /project/<b>{projectAddress}</b>
                  </span>
                  {projectStatus.kind === "available" ? (
                    <span className="wc-ok">
                      <ObIcon name="done" />
                      Available
                    </span>
                  ) : projectStatus.kind === "checking" ? (
                    <span className="wc-muted">Checking…</span>
                  ) : null}
                </>
              )}
            </p>
          ) : null}
        </>
      ) : (
        <div className="sx-choose" role="radiogroup" aria-label="Organization">
          {offers.map((c) => (
            <button
              key={c.slug}
              type="button"
              role="radio"
              aria-checked={card?.slug === c.slug}
              className="sx-pick wc-pick"
              data-testid="welcome-org"
              onClick={() => setPicked(c.slug)}
            >
              <span className="cp-orgmark wc-mark" aria-hidden="true">
                {mark(c.name, c.slug)}
              </span>
              <span className="t">
                <b>{c.name}</b>
                <small>{cardHint(c)}</small>
              </span>
              <span className="wc-check" aria-hidden="true">
                <ObIcon name="done" />
              </span>
            </button>
          ))}
        </div>
      )}

      {problem ? (
        <p className="ob-err" role="alert">
          {problem}
        </p>
      ) : null}
    </ObShell>
  );
}
