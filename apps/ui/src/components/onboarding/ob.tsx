import Link from "next/link";
import type { ReactNode } from "react";
import { Logo } from "@/components/logo";
import { LINKS, extLink } from "@/lib/links";
import { emailInitials } from "@/lib/remembered-account";
import { SetupBar } from "@/components/shell/top-bar";
import type { User } from "@/lib/identity";
import { Aura } from "./aura";
import { FreshOnRestore } from "./fresh";
import "./ob.css";

// 16px onboarding icons from the design system's Flow previews (1.5 stroke, set by .ob-ic).
const P = {
  user: <><circle cx="8" cy="5.5" r="2.75" /><path d="M2.5 14c.6-2.9 2.8-4.5 5.5-4.5s4.9 1.6 5.5 4.5" /></>,
  building: <path d="M3 14V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1V14M10 6.5h2a1 1 0 0 1 1 1V14M1.5 14h13M5.5 5h2M5.5 8h2M5.5 11h2" />,
  folder: <path d="M1.75 4.5A1.5 1.5 0 0 1 3.25 3h3l1.5 1.75h5a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5z" />,
  code: <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9 3 7 13" />,
  book: <path d="M2.5 3.5c1.8-.9 3.8-.9 5.5.5v9c-1.7-1.4-3.7-1.4-5.5-.5zM13.5 3.5c-1.8-.9-3.8-.9-5.5.5v9c1.7-1.4 3.7-1.4 5.5-.5z" />,
  help: <><circle cx="8" cy="8" r="6.25" /><path d="M6.3 6.2a1.8 1.8 0 0 1 3.5.6c0 1.2-1.8 1.4-1.8 2.6M8 11.4v.1" /></>,
  mail: <><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2" /><path d="m2.5 4.5 5.5 4.25 5.5-4.25" /></>,
  clock: <><circle cx="8" cy="8" r="6.25" /><path d="M8 4.75V8l2.25 1.5" /></>,
  search: <><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3.25 3.25" /></>,
  lock: <><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></>,
  finger: <path d="M4.6 3.3A6 6 0 0 1 14 8.2v1M2.2 6.4A6 6 0 0 1 3.4 4.4M2 9.6v-1.4M5.4 13.8C4.6 12.4 4.3 10.8 4.3 8.5a3.7 3.7 0 0 1 7.4 0v.9M8 8.5c0 2.6.5 4.4 1.6 5.9M11.7 11.6c-.1.9-.3 1.7-.6 2.4M6.2 8.6c0 2.2.3 3.8 1 5.2" />,
  eye: <><path d="M1.5 8s2.4-4.75 6.5-4.75S14.5 8 14.5 8s-2.4 4.75-6.5 4.75S1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></>,
  team: <path d="M10.5 3.2a2.5 2.5 0 0 1 0 4.6M12.3 9.9c1.2.6 2 1.8 2.2 3.6M1.5 13.5c.4-2.4 2.2-3.8 4.5-3.8s4.1 1.4 4.5 3.8M8.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z" />,
  info: <><circle cx="8" cy="8" r="6.25" /><path d="M8 7.2v4M8 4.9v.1" /></>,
  warn: <><path d="M7.1 2.6a1 1 0 0 1 1.8 0l5.4 9.9a1 1 0 0 1-.9 1.5H2.6a1 1 0 0 1-.9-1.5z" /><path d="M8 6.3v3.4M8 11.6v.1" /></>,
  done: <><circle cx="8" cy="8" r="6.25" /><path d="m5.3 8.2 1.9 1.9 3.6-3.8" /></>,
  next: <path d="M3 8h10M9 4l4 4-4 4" />,
  back: <path d="M13 8H3M7 4 3 8l4 4" />,
  link: <path d="m6.5 9.5 3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1" />,
  out: <path d="M9 2.5h4.5V7M13.5 2.5l-6 6M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3" />,
  redo: <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3" />,
  close: <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />,
  chev: <path d="m6 3.5 4.5 4.5L6 12.5" />,
  userPlus: <><circle cx="6.5" cy="5.5" r="2.75" /><path d="M1.5 14c.6-2.9 2.6-4.5 5-4.5 1.2 0 2.3.4 3.1 1.1M12.5 9v4.5M10.25 11.25h4.5" /></>,
  key: <><circle cx="5.5" cy="10.5" r="3" /><path d="m7.6 8.4 5.9-5.9M11 5l1.75 1.75M9.5 6.5l1.25 1.25" /></>,
  phone: <><rect x="4" y="1.75" width="8" height="12.5" rx="1.75" /><path d="M7 11.75h2" /></>,
  shield: <path d="M8 1.75 2.75 3.75v4c0 3.1 2.2 5.6 5.25 6.5 3.05-.9 5.25-3.4 5.25-6.5v-4z" />,
} as const;
export type ObIconName = keyof typeof P;

/** An `aria-describedby` value from the ids that apply (falsy ones are skipped), or undefined. */
export function describedBy(...ids: (string | false | null | undefined)[]): string | undefined {
  return ids.filter(Boolean).join(" ") || undefined;
}

export function ObIcon({ name }: { name: ObIconName }) {
  return (
    <svg className="ob-ic" viewBox="0 0 16 16" aria-hidden="true">
      {P[name]}
    </svg>
  );
}

export interface ObProps {
  title: string;
  lead: ReactNode;
  /** The account the flow is acting on, shown under the lead (Google's account pill). */
  account?: { email: string; changeHref?: string; onChange?: () => void };
  /** A request is in flight: the card's top edge runs an indeterminate bar. */
  busy?: boolean;
  /** The form, under the heading. */
  children?: ReactNode;
  /** Under the form: the primary button (full width) first, then at most one quiet action. */
  actions?: ReactNode;
  /** One line of small print under the form. */
  below?: ReactNode;
  /** Signed in (the organization step): the app's own top bar with the account menu replaces the public links. */
  user?: Pick<User, "name" | "email">;
}

/** The auth top bar: the logo on the left, the four public links on the right. */
function AuthNav() {
  return (
    <header className="sx-nav">
      <a className="sx-logo" href="/" aria-label="APILens">
        <Logo height={28} />
      </a>
      <nav className="sx-links" aria-label="APILens">
        <a {...extLink(LINKS.terms)}>Terms</a>
        <a {...extLink(LINKS.privacy)}>Privacy</a>
        <a {...extLink(LINKS.help)}>Support</a>
        <a {...extLink(LINKS.contact)}>Contact</a>
      </nav>
    </header>
  );
}

/**
 * The auth and onboarding frame: the top bar, then one 384px column on the page's own background.
 * Everything in the column shares one left and one right edge: heading, field, a full-width
 * primary button, and the quiet action under it as plain text on the same left edge. The
 * product's own controls (`.ob-l`, `.ob-in`, `.ah-btn`) at its own scale. While `busy`, a bar
 * runs along the top of the window.
 */
export function ObShell({ title, lead, account, busy, children, actions, below, user }: ObProps) {
  return (
    <div className={`ah sx${busy ? " is-busy" : ""}`}>
      <Aura />
      <FreshOnRestore />
      <div className={`sx-bar${busy ? " on" : ""}`} aria-hidden="true" />
      {user ? <SetupBar user={user} /> : <AuthNav />}
      <main className="sx-stage">
        <div className="sx-col">
          <header className="sx-head">
            <h1 className="sx-h">{title}</h1>
            <p className="sx-p">{lead}</p>
            {account ? (
              <div className="sx-acct" data-testid="account-chip">
                <span className="cp-av cp-av--sm" aria-hidden="true">
                  {emailInitials(account.email)}
                </span>
                <span className="sx-acct-e">{account.email}</span>
                {account.changeHref ? (
                  <Link className="cp-link" href={account.changeHref}>
                    Change
                  </Link>
                ) : account.onChange ? (
                  <button type="button" className="cp-link" onClick={account.onChange}>
                    Change
                  </button>
                ) : null}
              </div>
            ) : null}
          </header>
          <div className="sx-body">{children}</div>
          {actions ? <div className="sx-actions">{actions}</div> : null}
          {below ? <p className="sx-small">{below}</p> : null}
        </div>
      </main>
    </div>
  );
}

/** The frame while a route loads: skeleton bars where the heading and the form will be. */
export function ObSkeleton() {
  return (
    <div className="ah sx">
      <Aura />
      <AuthNav />
      <div className="sx-stage" aria-busy="true" aria-live="polite">
        <p className="sx-sr">Loading</p>
        <div className="sx-col">
          <span className="sx-sk sx-sk--h" />
          <span className="sx-sk sx-sk--p" />
          <span className="sx-sk sx-sk--l" />
          <span className="sx-sk sx-sk--f" />
          <span className="sx-sk sx-sk--btn" />
        </div>
      </div>
    </div>
  );
}

/** "Try another way": the other ways in, one row each, shown only when asked for. */
export function ObWays({ children }: { children: ReactNode }) {
  return <div className="sx-ways">{children}</div>;
}

export function ObWay({ icon, label, hint, onClick, href, disabled }: { icon: ObIconName; label: string; hint?: string; onClick?: () => void; href?: string; disabled?: boolean }) {
  const body = (
    <>
      <ObIcon name={icon} />
      <span className="t">
        <b>{label}</b>
        {hint ? <small>{hint}</small> : null}
      </span>
    </>
  );
  return href ? (
    <Link className="sx-way" href={href}>
      {body}
    </Link>
  ) : (
    <button type="button" className="sx-way" onClick={onClick} disabled={disabled}>
      {body}
    </button>
  );
}

/** A provider logo. Without `label` it is decorative: the button around it already names it. */
export const Brand = ({ src, label }: { src: string; label?: string }) => (
  <span
    className="al-brand"
    style={{ ["--src" as string]: `url(https://cdn.jsdelivr.net/npm/simple-icons@13.21.0/icons/${src}.svg)`, width: 16, height: 16 }}
    {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
  />
);
