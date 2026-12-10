"use client";

import { unstable_rethrow, useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { type CreateResult, type JoinResult, acceptInvitation, continueToOrganization, createOrganization, restoreOrganization } from "@/app/(auth)/onboarding/welcome/actions";
import { leaveFlow } from "@/lib/leave-flow";
import { type SlugStatus, checkableSlug, createSlugChecker, offeredSuggestions } from "@/lib/org-slug";
import { ORG_NAME_MAX, addressHelp, addressProblem, cleanedNote, createFailure, deletedNotice, nameCounter, nameProblem, scriptSuggestions, finalAddress, orgAddress, sameDomainCallout, suggestionsLabel, takenMessage, typedAddress } from "@/lib/org-step";
import { roleLabel } from "@/lib/scope";
import { type WelcomeCard, lostInvitationNotice, suggestedOrgName, welcomeHeading } from "@/lib/welcome";
import { DeletedOrgNotice } from "../org/deleted-org";
import { Notice } from "./auth-primitives";
import { ObIcon, ObShell } from "./ob";
import "./welcome.css";

const FAILED = "Something went wrong. Try again in a moment.";

/** The line under an organization: that they are already in, or who invited them. */
function cardHint(card: WelcomeCard): string {
  if (card.kind === "member") return card.role ? `You’re a member · ${roleLabel(card.role)}` : "You’re already a member";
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
 *   - Neither: name a new organization. The address follows the name and shows as one line under
 *     it, editable on demand. Its first project is the next step, on the organization's own
 *     "Create a project" page (Supabase's /new, then /new/<org>).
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

  // Invited: only the invitations (and organizations already joined). Otherwise every offer.
  // Every card is now an invitation or a membership; there is no third kind to filter out.
  const offers = cards;
  const [chose, setChose] = useState(offers.length === 0);
  // With nothing left on offer (the last invitation went stale), naming one is all there is: never
  // an empty list over a disabled Join button.
  const creating = chose || offers.length === 0;
  // The invitation that went stale when the user tried to join it, until the reloaded list shows it.
  const [lost, setLost] = useState<{ slug: string; name: string } | null>(null);
  const lostNotice = lostInvitationNotice(lost, offers);
  const [picked, setPicked] = useState(offers.find((c) => c.slug === preferred)?.slug ?? offers[0]?.slug ?? "");
  // A card that went stale (accepted or revoked elsewhere) is gone from the reloaded list.
  const card = offers.find((c) => c.slug === picked) ?? offers[0];

  const [typedOrg, setTypedOrg] = useState("");
  const [orgEdited, setOrgEdited] = useState(false);
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [editingSlug, setEditingSlug] = useState(false);
  // What was last typed into the address field, to say what cleaning made of it (O11).
  const [rawSlug, setRawSlug] = useState("");
  // The name changed after the address was edited: say it no longer follows (O12).
  const [renamedSinceEdit, setRenamedSinceEdit] = useState(false);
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
  // The address follows the name until it is edited (O1–O3, O10).
  const address = slugEdited ? finalAddress(slug) : orgAddress(orgName);
  const mine = owned.includes(address);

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

  const status: SlugStatus =
    checked?.slug === address ? checked.status : creating && checkableSlug(address) && !mine ? { kind: "checking" } : { kind: "idle" };
  const taken = status.kind === "taken";
  const freeAddresses = offeredSuggestions(offered, address, status);
  // O20: creating failed; the notice says so and the same button retries.
  const [createError, setCreateError] = useState<string | null>(null);
  const longEnough = !nameProblem(orgName);
  // O15, O18: said once the name was touched; O14, O17: the address that can't be checked.
  const nameIssue = orgEdited ? nameProblem(orgName) : null;
  const counter = nameCounter(orgName);
  const addressIssue = creating ? addressProblem(address, orgName) : null;
  const noAddress = creating && longEnough && !checkableSlug(address);
  // O17: a name with no letters a link can use gives no address; offer ones from the email and name.
  const scriptOffers = noAddress && !address ? scriptSuggestions(user.email, name) : [];
  const canCreate = longEnough && checkableSlug(address) && (mine || status.kind === "available" || status.kind === "unknown");
  const ready = creating ? canCreate : Boolean(card);
  // A taken or unusable address opens the address field, with the API's suggestions.
  const showSlug = editingSlug || taken || noAddress;

  const pickAddress = (s: string) => {
    setSlugEdited(true);
    setRenamedSinceEdit(false);
    setRawSlug("");
    setSlug(s);
  };
  const typeAddress = (raw: string) => {
    setSlugEdited(true);
    setRenamedSinceEdit(false);
    setRawSlug(raw);
    setSlug(typedAddress(raw));
  };
  // "Reset address": follow the name again.
  const resetAddress = () => {
    setSlugEdited(false);
    setRenamedSinceEdit(false);
    setRawSlug("");
    setSlug("");
  };
  const note = rawSlug ? cleanedNote(rawSlug, address) : null;
  // O8: the user's own recently deleted organization had this address.
  const deleted = creating && status.kind === "available" ? (status.yoursDeleted ?? null) : null;
  const restore = () =>
    startBusy(async () => {
      setProblem(null);
      const result = await restoreOrganization(address).catch((err: unknown) => {
        unstable_rethrow(err);
        return { ok: false as const, error: FAILED };
      });
      if (result.ok) leaveFlow(result.href);
      else setProblem(result.error);
    });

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
      setCreateError(null);
      const guard = async <T,>(run: () => Promise<T>, failed: T): Promise<T> =>
        run().catch((err: unknown) => {
          unstable_rethrow(err);
          return failed;
        });

      const target = address;
      const result = await guard<JoinResult | CreateResult>(
        () =>
          creating || !card
            ? createOrganization(orgName, target)
            : card.kind === "invitation"
              ? acceptInvitation(card.id)
              : continueToOrganization(card.slug),
        { ok: false as const, error: FAILED },
      );
      if (result.ok) {
        // A new organization goes on to its first project; the rest land where the result says.
        leaveFlow(result.href);
        return;
      }
      if ("suggestions" in result) {
        // Taken between the check and the click: say so on the field, with the API's suggestions.
        noteChecked(target, { kind: "taken", suggestions: result.suggestions, raced: true });
        return;
      }
      if (creating && "code" in result) {
        setCreateError(createFailure(orgName, result.code));
        return;
      }
      if ("stale" in result && result.stale && card) {
        // An invitation that no longer stands: reload what is on offer and say why it went.
        setLost({ slug: card.slug, name: card.name });
        router.refresh();
        return;
      }
      setProblem(result.error);
    });

  const listing = welcomeHeading(offers);
  const title = settled ? `Welcome to ${cards[0].name}` : creating ? "Name your organization" : listing.title;
  const lead = settled
    ? "You’re in. Your team’s requests, traces and errors are waiting."
    : creating
      ? "It’s where your projects and your team live. You can rename it any time."
      : listing.lead;
  const label = creating ? (createError ? "Try again" : deleted ? "Create a new organization" : "Create organization") : card?.kind === "member" ? `Continue to ${card.name}` : `Join ${card?.name ?? ""}`;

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
            <button type="button" className="ah-btn ah-btn--ghost" onClick={() => setChose((c) => !c)} disabled={busy}>
              {creating ? "Join your team instead" : "Create a new organization instead"}
            </button>
          ) : null}
        </>
      }
    >
      {deletedOrg ? <DeletedOrgNotice slug={deletedOrg} /> : null}
      {createError && creating ? (
        <Notice key={createError} tone="error" dismissible code="create_failed">
          {createError}
        </Notice>
      ) : null}
      {deleted ? (
        <Notice key={deleted.deleted_at} tone="info" dismissible code="yours_deleted">
          {deletedNotice(deleted)}
        </Notice>
      ) : null}
      {lostNotice ? (
        <Notice key={lost?.slug} tone={lostNotice.tone} dismissible code="invitation_gone">
          {lostNotice.text}
        </Notice>
      ) : null}
      {/* Settled: neither the picker nor the create form — just the action that continues in. */}
      {settled ? null : creating ? (
        <>
          <div className="ob-f">
            <label className="ob-l" htmlFor="wc-org">
              Organization name
            </label>
            <div className={`ob-in${nameIssue ? " bad" : ""}`}>
              <input
                id="wc-org"
                autoComplete="organization"
                autoFocus
                maxLength={ORG_NAME_MAX}
                aria-invalid={Boolean(nameIssue)}
                aria-describedby={nameIssue ? "wc-org-msg" : undefined}
                placeholder="Acme"
                value={orgName}
                onChange={(e) => {
                  setOrgEdited(true);
                  // A picked suggestion belonged to the old name: the address follows the name again.
                  if (offered.includes(slug)) setSlugEdited(false);
                  else if (slugEdited) setRenamedSinceEdit(true);
                  setTypedOrg(e.target.value);
                }}
              />
            </div>
            {nameIssue ? (
              <p id="wc-org-msg" className="ob-err" role="alert">
                {nameIssue}
              </p>
            ) : counter ? (
              <p className="sx-help wc-count">{counter}</p>
            ) : null}
          </div>

          {showSlug ? (
            <div className="ob-f">
              <div className="wc-lrow">
                <label className="ob-l" htmlFor="wc-slug">
                  Address
                </label>
                {slugEdited ? (
                  <button type="button" className="cp-link" onClick={resetAddress}>
                    Reset address
                  </button>
                ) : null}
              </div>
              <div className={`ob-in${taken || noAddress ? " bad" : ""}`}>
                {host ? <span className="pre">{host}/org/</span> : null}
                <input
                  id="wc-slug"
                  value={slugEdited ? slug : address}
                  maxLength={100}
                  onChange={(e) => typeAddress(e.target.value)}
                  aria-invalid={taken || noAddress}
                  aria-describedby="wc-slug-msg"
                />
              </div>
              {!taken && !noAddress ? <p className="sx-help">{note ?? addressHelp({ following: !slugEdited, renamedSinceEdit })}</p> : null}
            </div>
          ) : null}
          {taken ? (
            <p id="wc-slug-msg" className="ob-err" role="alert">
              {takenMessage({ address, host, name: orgName, reason: status.reason, raced: status.raced, sameDomain: status.sameDomain })}
            </p>
          ) : noAddress ? (
            <p id="wc-slug-msg" className="ob-err" role="alert">
              {addressIssue ?? "Enter an address: lower-case letters, digits and hyphens."}
            </p>
          ) : checkableSlug(address) ? (
            <p id="wc-slug-msg" className="wc-addr" aria-live="polite">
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
              ) : status.kind === "unknown" ? (
                // O19: the lookup failed; creating still works and the server decides.
                <span className="wc-muted">Couldn’t check now. We’ll confirm when you create.</span>
              ) : null}
              {showSlug ? null : (
                <button type="button" className="cp-link" onClick={() => setEditingSlug(true)}>
                  Edit
                </button>
              )}
            </p>
          ) : null}
          {taken && status.sameDomain ? (
            // O7: colleagues at the user's company domain probably use it; joining them comes first.
            <div className="wc-callout" data-testid="same-domain">
              <ObIcon name="team" />
              <span className="t">
                <b>{sameDomainCallout({ address, host, email: user.email }).title}</b>
                <small>{sameDomainCallout({ address, host, email: user.email }).text}</small>
              </span>
            </div>
          ) : null}
          {deleted ? (
            // O8: the user's own deleted organization had this address: bring it back instead.
            <div className="wc-callout" data-testid="restore-org">
              <ObIcon name="redo" />
              <span className="t">
                <b>Restore {deleted.name} instead?</b>
                <small>Brings back its projects, keys and members as they were.</small>
                <button type="button" className="cp-link" onClick={restore} disabled={busy}>
                  Restore {deleted.name}
                </button>
              </span>
            </div>
          ) : null}
          {freeAddresses.length > 0 || scriptOffers.length > 0 ? (
            <div className="wc-sugg">
              <p className="wc-sugg-l">{suggestionsLabel(taken && Boolean(status.sameDomain))}</p>
              {/* Badges with the address only: one click fills the field (O6). */}
              <span className="cp-chips">
                {(freeAddresses.length > 0 ? freeAddresses : scriptOffers).map((s) => (
                  <button key={s} type="button" className={`cp-chip wc-badge${s === address ? " on" : ""}`} aria-pressed={s === address} onClick={() => pickAddress(s)}>
                    <ObIcon name="done" />
                    {s}
                  </button>
                ))}
              </span>
            </div>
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
