"use client";

import { type FormEvent, useId, useState, useTransition } from "react";
import { saveEmailPreferences } from "@/app/settings/email-actions";
import { type SaveHomeScreenResult, saveHomeScreen } from "@/app/settings/home-actions";
import type { EmailPreferences } from "@/lib/email-preferences";
import type { HomeScreen } from "@/lib/identity";
import { HOME_SCREEN_CHOICES } from "@/lib/landing";
import "../org-settings/org-settings.css";
import "./account.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/** `/settings/preferences` (#994): the account's preferences, one card each. */
export function PreferencesSettings({ home, emails }: { home: HomeScreen | null; emails: EmailPreferences }) {
  return (
    <div className="os acct-os">
      {/* With one home screen left (Explore) there is nothing to pick. */}
      {HOME_SCREEN_CHOICES.length > 1 ? <HomeScreenCard initial={home} /> : null}
      <EmailsCard initial={emails} />
    </div>
  );
}

/** The optional emails, each a switch saved at once. Security and sign-in emails are always sent. */
const EMAIL_SWITCHES: { key: keyof EmailPreferences; label: string; help: string }[] = [
  {
    key: "security_emails",
    label: "Project emails",
    help: "When an API key, the default access or the state of a project you administer changes, and before an API key expires.",
  },
  { key: "team_emails", label: "Team emails", help: "When someone you invited joins an organization." },
];

/**
 * The "Emails" card: turns the optional emails on or off. Linked from those emails' footers. A switch
 * saves on click and goes back if the save fails.
 */
function EmailsCard({ initial }: { initial: EmailPreferences }) {
  const id = useId();
  const [prefs, setPrefs] = useState(initial);
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();

  const toggle = (key: keyof EmailPreferences) => {
    if (pending) return;
    const before = prefs;
    const next = { ...prefs, [key]: !prefs[key] };
    setPrefs(next);
    setStatus(null);
    start(async () => {
      const result = await saveEmailPreferences(next);
      if (result.ok) {
        setPrefs(result.saved);
        setStatus({ tone: "ok", text: "Email preferences saved." });
      } else {
        setPrefs(before);
        setStatus({ tone: "err", text: result.error });
      }
    });
  };

  return (
    <section className="os-card" aria-labelledby={`${id}-head`}>
      <div className="os-card__head">
        <h2 id={`${id}-head`}>Emails</h2>
        <p>Sign-in codes, security alerts and account deletion notices are always sent.</p>
      </div>
      <div className="os-card__body">
        {EMAIL_SWITCHES.map((s) => (
          <button
            key={s.key}
            type="button"
            className="os-toggle"
            role="switch"
            aria-checked={prefs[s.key]}
            aria-labelledby={`${id}-${s.key}-l`}
            aria-describedby={`${id}-${s.key}-h`}
            disabled={pending}
            onClick={() => toggle(s.key)}
          >
            <span className="t">
              <b id={`${id}-${s.key}-l`}>{s.label}</b>
              <span id={`${id}-${s.key}-h`}>{s.help}</span>
            </span>
            <span className={`ob-sw${prefs[s.key] ? " on" : ""}`} aria-hidden="true" />
          </button>
        ))}
      </div>
      <div className="os-card__foot">
        <span className={`os-status${status ? ` ${status.tone}` : ""}`} role="status" aria-live="polite">
          {status?.text ?? ""}
        </span>
      </div>
    </section>
  );
}

/**
 * The "Home screen" card (#994): the view a project opens on, the same choice onboarding asks
 * for. `initial` is the saved one, null when none is saved yet.
 */
function HomeScreenCard({ initial }: { initial: HomeScreen | null }) {
  const id = useId();
  const [saved, setSaved] = useState<HomeScreen | null>(initial);
  // A stored screen whose page is not live any more (Exceptions, while Errors
  // is "Coming soon") shows the choice it now opens, so a radio is always on.
  const [selected, setSelected] = useState<HomeScreen | null>(
    initial && HOME_SCREEN_CHOICES.some((c) => c.id === initial) ? initial : initial ? HOME_SCREEN_CHOICES[0].id : null,
  );
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();
  const dirty = selected !== null && selected !== saved;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || !selected || pending) return;
    start(async () => {
      const result: SaveHomeScreenResult = await saveHomeScreen(selected);
      if (result.ok) {
        setSaved(result.home);
        setSelected(result.home);
        setStatus({ tone: "ok", text: "Home screen saved." });
      } else {
        setStatus({ tone: "err", text: result.error });
      }
    });
  };

  return (
    <form className="os-card" onSubmit={submit} aria-labelledby={`${id}-head`}>
      <div className="os-card__head">
        <h2 id={`${id}-head`}>Home screen</h2>
        <p>What a project opens on when you sign in. A project without data opens SDK setup instead.</p>
      </div>
      <div className="os-card__body">
        <fieldset className="ac-home" disabled={pending}>
          <legend className="sr-only">Home screen</legend>
          {HOME_SCREEN_CHOICES.map((c) => (
            <label key={c.id} className={`ac-home__choice${selected === c.id ? " on" : ""}`}>
              <input
                type="radio"
                name={`${id}-home`}
                value={c.id}
                checked={selected === c.id}
                aria-describedby={`${id}-${c.id}-help`}
                onChange={() => {
                  setSelected(c.id);
                  setStatus(null);
                }}
              />
              <span>
                <b>{c.label}</b>
                <span id={`${id}-${c.id}-help`}>{c.help}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </div>
      <div className="os-card__foot">
        <span className={`os-status${status ? ` ${status.tone}` : ""}`} role="status" aria-live="polite">
          {status?.text ?? ""}
        </span>
        {dirty ? (
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setSelected(saved)} disabled={pending}>
            Cancel
          </button>
        ) : null}
        <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={!dirty || pending}>
          Save
        </button>
      </div>
    </form>
  );
}
