"use client";

import { type ClipboardEvent, type KeyboardEvent, useRef, useState } from "react";
import { inviteMembers } from "@/app/org/[org]/team/member-actions";
import type { InviteRole, User } from "@/lib/identity";
import { INVITE_ROLES, type InviteChip, addInviteChips, inviteEntries } from "@/lib/invite-input";
import { COMPACT_CHIPS, attentionLabel, chipReason, chipState, commonRole, readyChips, refusedChips, sendLabel, sendProblem, setAllRoles, teamSummary } from "@/lib/invite-team";
import { leaveFlow } from "@/lib/leave-flow";
import { roleLabel } from "@/lib/scope";
import { BusyButton, QuietAction } from "./auth-primitives";
import { Notice } from "../notice";
import { ObIcon, ObShell } from "./ob";
import "./invite-team.css";

const FAILED = "We couldn’t send the invitations. Try again in a moment.";

function RoleSelect({ value, onChange, label, disabled, className }: { value: InviteRole; onChange: (r: InviteRole) => void; label: string; disabled?: boolean; className?: string }) {
  return (
    <select className={className ?? "it-role"} value={value} aria-label={label} disabled={disabled} onClick={(e) => e.stopPropagation()} onChange={(e) => onChange(e.target.value as InviteRole)}>
      {INVITE_ROLES.map((r) => (
        <option key={r} value={r}>
          {roleLabel(r)}
        </option>
      ))}
    </select>
  );
}

/**
 * "Invite your team" (78:742, 98:1183), right after creating an organization: work emails as
 * chips, each with its own role. The compact field shows the first few and "+N more", which opens
 * the full list (one row per person); "Set all to" gives everyone one role. Sending goes to the
 * organization's invitations; "Skip for now" goes on to `next`.
 */
export function InviteTeam({ org, user, members = [], next }: { org: { slug: string; name: string }; user: Pick<User, "name" | "email">; members?: string[]; next: string }) {
  const [chips, setChips] = useState<InviteChip[]>([]);
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // After sending, what went out while the refused ones stay flagged in the field.
  const [sent, setSent] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const memberSet = new Set(members.map((m) => m.toLowerCase()));

  // New chips take the role everyone has, else Member.
  const role = commonRole(chips) ?? "member";
  const ready = readyChips(chips, memberSet);
  const summary = teamSummary(chips, memberSet);

  const commit = (text: string) => {
    if (!text.trim()) return;
    setChips((cs) => addInviteChips(cs, text, role));
    setDraft("");
  };
  const remove = (i: number) => {
    setChips((cs) => cs.filter((_, j) => j !== i));
    input.current?.focus();
  };
  const setRole = (i: number, r: InviteRole) => setChips((cs) => cs.map((c, j) => (j === i ? { ...c, role: r } : c)));

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const typed = draft.trim() !== "";
    if (e.key === "Enter" || e.key === "," || e.key === ";" || ((e.key === " " || e.key === "Tab") && typed)) {
      if (e.key === "Enter" && !typed) return;
      e.preventDefault();
      commit(draft);
    } else if (e.key === "Backspace" && draft === "" && chips.length > 0) {
      e.preventDefault();
      remove(chips.length - 1);
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!/[\s,;]/.test(text.trim())) return;
    e.preventDefault();
    commit(`${draft} ${text}`);
  };

  const send = async () => {
    // What is still being typed goes too.
    const all = draft.trim() ? addInviteChips(chips, draft, role) : chips;
    if (all !== chips) {
      setChips(all);
      setDraft("");
    }
    const problem = sendProblem(all, memberSet);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const result = await inviteMembers(org.slug, inviteEntries(readyChips(all, memberSet))).catch(() => ({ ok: false as const, error: FAILED }));
    if (result.ok) {
      // The server has the last word: anyone it refused stays, flagged with why, so nothing is
      // silently dropped. Everyone sent: go on.
      const refused = "results" in result && result.results ? refusedChips(all, result.results, org.name) : [];
      if (refused.length === 0) {
        leaveFlow(next);
        return;
      }
      setChips(refused);
      setSent(result.message);
      setExpanded(true);
      setBusy(false);
      return;
    }
    setError(result.error);
    setBusy(false);
  };

  const shown = expanded ? chips : chips.slice(0, COMPACT_CHIPS);
  const more = chips.length - shown.length;
  const entry = (
    <input
      ref={input}
      id="it-emails"
      type="text"
      inputMode="email"
      className="it-entry"
      value={draft}
      placeholder={chips.length ? "Add emails…" : "teammate@company.com"}
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      autoFocus
      disabled={busy}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={onKey}
      onPaste={onPaste}
      aria-describedby="it-help"
    />
  );

  return (
    <ObShell
      user={user}
      busy={busy}
      title="Invite your team"
      lead={`They’ll join ${org.name} and see its projects with you. You can skip this and invite people later from Team.`}
      actions={
        <>
          <BusyButton busy={busy} disabled={ready.length === 0 && !draft.trim()} onClick={send}>
            {sendLabel(Math.max(1, ready.length))}
          </BusyButton>
          <QuietAction onClick={() => leaveFlow(next)} disabled={busy}>
            Skip for now
          </QuietAction>
        </>
      }
    >
      {error ? (
        <Notice tone="error" code="invite_failed">
          {error}
        </Notice>
      ) : sent ? (
        <Notice tone="info" code="invite_sent" dismissible>
          {sent} Fix or remove the flagged ones, or skip.
        </Notice>
      ) : null}
      <div className="ob-f">
        <div className="it-lrow">
          <label className="ob-l" htmlFor="it-emails">
            Work emails
          </label>
          {expanded ? (
            <button type="button" className="cp-link" onClick={() => setExpanded(false)}>
              Show fewer
            </button>
          ) : null}
        </div>
        {expanded ? (
          // The full list (98:1183): the entry on top, one row per person, scrolling past six.
          <div className="it-list" onClick={() => input.current?.focus()}>
            <div className="it-list-entry">
              <ObIcon name="user" />
              {entry}
            </div>
            <ul className="it-rows" aria-label="People to invite">
              {chips.map((c, i) => {
                const state = chipState(c, memberSet);
                const why = chipReason(c, memberSet, org.name);
                return (
                <li key={c.email} className={`it-row is-${state}`}>
                  {why ? (
                    <span className="it-av it-av--flag" aria-hidden="true">
                      <ObIcon name="warn" />
                    </span>
                  ) : (
                    <span className="it-av" aria-hidden="true">
                      {c.email[0]?.toUpperCase()}
                    </span>
                  )}
                  <span className="it-email">{c.email}</span>
                  {why ? <span className="it-why">{why}</span> : <RoleSelect value={c.role} onChange={(r) => setRole(i, r)} label={`Role for ${c.email}`} disabled={busy} />}
                  <button type="button" className="it-x" aria-label={`Remove ${c.email}`} disabled={busy} onClick={() => remove(i)}>
                    ×
                  </button>
                </li>
                );
              })}
            </ul>
            {chips.length > 6 ? <p className="it-more-note">{chips.length - 6} more people · scroll</p> : null}
          </div>
        ) : (
          // Compact (78:742): the first few chips, then "+N more".
          <div className="it-field" onClick={() => input.current?.focus()}>
            <ul className="it-chips" aria-label="People to invite">
              {shown.map((c, i) => {
                const state = chipState(c, memberSet);
                const why = chipReason(c, memberSet, org.name);
                return (
                <li key={c.email} className={`it-chip is-${state}`} title={why ?? undefined}>
                  {why ? <ObIcon name="warn" /> : null}
                  <span className="it-email">{c.email}</span>
                  {why ? <span className="sx-sr">{why}</span> : <RoleSelect value={c.role} onChange={(r) => setRole(i, r)} label={`Role for ${c.email}`} disabled={busy} />}
                  <button
                    type="button"
                    className="it-x"
                    aria-label={`Remove ${c.email}`}
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      remove(i);
                    }}
                  >
                    ×
                  </button>
                </li>
                );
              })}
            </ul>
            {more > 0 ? (
              <button
                type="button"
                className="it-morechip"
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded(true);
                }}
              >
                +{more} more
              </button>
            ) : null}
            {entry}
          </div>
        )}
        <p id="it-help" className="sx-help">
          Paste a list or separate with commas. Each person gets their own role.
        </p>
        {chips.length > 0 ? (
          <div className="it-summary">
            <span className="it-count">
              {summary.people} · {summary.detail}
              {summary.attention > 0 ? (
                // 108:1666: who can't be invited is flagged before anything is sent.
                <>
                  {" · "}
                  <span className="it-attn">
                    <ObIcon name="warn" />
                    {attentionLabel(summary.attention)}
                  </span>{" "}
                  <button type="button" className="cp-link" onClick={() => setExpanded(true)}>
                    Review
                  </button>
                </>
              ) : null}
            </span>
            <span className="it-setall">
              Set all to{" "}
              <RoleSelect className="it-setall-role" value={commonRole(chips) ?? role} onChange={(r) => setChips((cs) => setAllRoles(cs, r))} label="Set everyone’s role" disabled={busy} />
            </span>
          </div>
        ) : null}
      </div>
    </ObShell>
  );
}
