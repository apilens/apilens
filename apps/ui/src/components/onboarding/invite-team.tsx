"use client";

import { type FormEvent, useState, useTransition } from "react";
import { inviteMembers } from "@/app/org/[org]/team/member-actions";
import { InviteInput } from "@/components/invite-input";
import { type InviteChip, addInviteChips, inviteChipsError, inviteEntries, sendInvitesLabel } from "@/lib/invite-input";
import { leaveFlow } from "@/lib/leave-flow";
import { ObShell } from "./ob";

/**
 * Onboarding's "Invite your team" step (#336): the organization was just created, so it is empty.
 * One chip field (Enter, comma or paste after each address; each chip carries its own role,
 * Member by default), "Send invitations", and "Skip for now". Either way the user lands on `next`
 * (the new project's setup guide). Invitations reuse the members page's action.
 */
export function InviteTeam({ org, next, user }: { org: { slug: string; name: string }; next: string; user: { name: string | null; email: string } }) {
  const [chips, setChips] = useState<InviteChip[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [leaving, setLeaving] = useState(false);
  // What would be sent: the chips plus the address still being typed.
  const all = addInviteChips(chips, draft, "member");
  const count = all.filter((c) => c.valid).length;
  const busy = pending || leaving;

  const skip = () => {
    setLeaving(true);
    leaveFlow(next);
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setChips(all);
    setDraft("");
    const problem = inviteChipsError(all);
    if (problem) return setError(problem);
    start(async () => {
      const result = await inviteMembers(org.slug, inviteEntries(all));
      if (!result.ok) return setError(result.error);
      setLeaving(true);
      leaveFlow(next);
    });
  };

  return (
    <ObShell
      user={user}
      busy={busy}
      title="Invite your team"
      lead={`They’ll see the same requests, traces and errors in ${org.name}. You can always do this later.`}
      actions={
        <>
          <button type="submit" form="it-form" className={`ah-btn ah-btn--primary ah-btn--lg${pending ? " is-loading" : ""}`} disabled={busy || count === 0} aria-busy={pending || undefined}>
            {count > 0 ? sendInvitesLabel(count) : "Send invitations"}
          </button>
          <button type="button" className="ah-btn ah-btn--ghost" onClick={skip} disabled={busy}>
            Skip for now
          </button>
        </>
      }
    >
      <form id="it-form" onSubmit={submit} noValidate>
        <div className="ob-f">
          <label className="ob-l" htmlFor="it-emails">
            Work emails
          </label>
          <InviteInput
            id="it-emails"
            chips={chips}
            onChange={(c) => {
              setChips(c);
              setError(null);
            }}
            draft={draft}
            onDraftChange={(d) => {
              setDraft(d);
              setError(null);
            }}
            role="member"
            invalid={error !== null}
            describedBy={error ? "it-err" : "it-help"}
            disabled={busy}
            autoFocus
            placeholder="teammate@company.com"
          />
          {error ? (
            <p id="it-err" className="ob-err" role="alert">
              {error}
            </p>
          ) : (
            <p id="it-help" className="sx-help">
              Press Enter or comma after each address. Everyone joins as a Member; change it on their chip.
            </p>
          )}
        </div>
      </form>
    </ObShell>
  );
}
