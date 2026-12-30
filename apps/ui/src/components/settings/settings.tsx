"use client";

// The settings anatomy (Figma 5.13 "Settings, made lean", 2026-12-28), shared by Project settings and
// Access: a page is a title, one sentence and a few cards; a card is a list of rows with what it is
// on the left and its control on the right. Every settings page builds from these, and their look
// lives in settings.css only (the `st-` classes), so a change here changes every page.

import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { radioKeyTarget } from "@/lib/radio-group";
import { CopyAction } from "../copy-action";
import { PageHeader } from "../page-header";
import "./settings.css";

/**
 * A settings page: the section's title as the H1 with its one-line lead, at most one primary
 * action at the right (`actions`), then the cards, in the page frame's settings column
 * (`.page--measure`: --page-settings, 720px; `wide` for table pages: --page-settings-wide, 880px).
 */
export function SettingsPage({ title, lead, actions, wide, children }: { title: string; lead?: ReactNode; actions?: ReactNode; wide?: boolean; children: ReactNode }) {
  return (
    <div className={`page page--measure${wide ? " page--wide" : ""} st`}>
      <PageHeader title={title} lead={lead} actions={actions} className="st-head" />
      <div className="st-stack">{children}</div>
    </div>
  );
}

/**
 * A card: a title and an optional sentence, then rows (SettingRow), a list, or free content.
 * `tone="danger"` is the Danger zone; `tone="accent"` a highlighted tip. `actions` sit at the
 * right of the title; `id` is an anchor other pages link to (`#danger`).
 */
export function SettingsCard({
  title,
  description,
  tone,
  actions,
  id,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  tone?: "danger" | "accent";
  actions?: ReactNode;
  id?: string;
  children?: ReactNode;
}) {
  const headId = id ? `${id}-title` : undefined;
  return (
    <section id={id} className={`st-card${tone ? ` st-card--${tone}` : ""}`} aria-labelledby={title ? headId : undefined}>
      {title || description || actions ? (
        <div className="st-card__head">
          <div className="st-card__text">
            {title ? <h2 id={headId}>{title}</h2> : null}
            {description ? <p>{description}</p> : null}
          </div>
          {actions ? <div className="st-card__actions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/**
 * One row of a card: label and an optional description on the left, the control on the right.
 * `align="top"` keeps the label at the top for a tall control (a wrap of chips). `htmlFor` ties
 * the label to the control's input. `lead` sits before the text (a status dot); `error` shows
 * under the description, with `errorId` for the control's `aria-describedby`, as `descriptionId`
 * is for the description.
 */
export function SettingRow({
  label,
  description,
  descriptionId,
  htmlFor,
  align,
  lead,
  error,
  errorId,
  children,
}: {
  label: ReactNode;
  description?: ReactNode;
  descriptionId?: string;
  htmlFor?: string;
  align?: "top";
  lead?: ReactNode;
  error?: ReactNode;
  errorId?: string;
  children?: ReactNode;
}) {
  return (
    <div className={`st-row${align === "top" ? " st-row--top" : ""}`}>
      {lead ? <span className="st-row__lead">{lead}</span> : null}
      <div className="st-row__text">
        {htmlFor ? (
          <label className="st-row__label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="st-row__label">{label}</span>
        )}
        {description ? (
          <span className="st-row__desc" id={descriptionId}>
            {description}
          </span>
        ) : null}
        {error ? (
          <span className="st-field-err" id={errorId}>
            {error}
          </span>
        ) : null}
      </div>
      {children !== undefined ? <div className="st-row__control">{children}</div> : null}
    </div>
  );
}

/**
 * A switch control for a SettingRow: `role="switch"`, labelled by the row's label through `label`;
 * `describedBy` points at the row's description.
 */
export function Switch({ on, disabled, label, describedBy, onChange }: { on: boolean; disabled?: boolean; label: string; describedBy?: string; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      className={`st-switch${on ? " on" : ""}`}
      role="switch"
      aria-checked={on}
      aria-label={label}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!on)}
    >
      <span className="st-switch__knob" aria-hidden="true" />
    </button>
  );
}

/**
 * A segmented control: one of a few options, the picked one raised. A radio group by keyboard
 * too (lib/radio-group): one Tab stop; the arrow keys, Home and End move and pick.
 */
export function Segmented<T extends string>({
  value,
  options,
  label,
  disabled,
  onChange,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  label: string;
  disabled?: boolean;
  onChange: (v: T) => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const picked = Math.max(
    options.findIndex((o) => o.value === value),
    0,
  );
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const to = radioKeyTarget(e.key, picked, options.map(() => false));
    if (to === null) return;
    e.preventDefault();
    onChange(options[to].value);
    group.current?.querySelectorAll<HTMLButtonElement>("button")[to]?.focus();
  };
  return (
    <div ref={group} className="st-seg" role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((o, i) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={i === picked ? 0 : -1}
          className={o.value === value ? "on" : undefined}
          disabled={disabled}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A chip: a mono value; `locked` for a built-in one (no remove), else `onRemove` shows ×. */
export function Chip({ children, locked, onRemove, removeLabel }: { children: ReactNode; locked?: boolean; onRemove?: () => void; removeLabel?: string }) {
  return (
    <span className={`st-chip${locked ? " st-chip--locked" : ""}`}>
      <span className="st-chip__v">{children}</span>
      {locked ? (
        <span className="st-chip__lock" aria-label="Built in">
          <LockGlyph />
        </span>
      ) : onRemove ? (
        <button type="button" className="st-chip__x" aria-label={removeLabel ?? "Remove"} onClick={onRemove}>
          ×
        </button>
      ) : null}
    </span>
  );
}

/** The small lock of a built-in chip, for inline use ("🔒 built in"). */
export function LockGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/** A number tile: label, the value large, and a line under it (`tone` colours that line). */
export function StatTile({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "ok" | "warn" | "err" }) {
  return (
    <div className="st-tile">
      <span className="st-tile__l">{label}</span>
      <span className="st-tile__v">{value}</span>
      {sub ? <span className={`st-tile__s${tone ? ` st-tile__s--${tone}` : ""}`}>{sub}</span> : null}
    </div>
  );
}

/** A row of StatTiles, equal widths. `joined` inside a card, over the chart that explains them: split by lines instead of boxes. */
export function StatTiles({ joined, children }: { joined?: boolean; children: ReactNode }) {
  return <div className={`st-tiles${joined ? " st-tiles--joined" : ""}`}>{children}</div>;
}

/**
 * The save bar: shows only while something changed (`dirty`), with what changed, Discard and
 * Save. `status` replaces the line after a save, or while still dirty after a failed one.
 */
export function SaveBar({
  dirty,
  pending,
  text,
  status,
  onDiscard,
  saveLabel = "Save",
  disabled,
}: {
  dirty: boolean;
  pending?: boolean;
  text?: string;
  status?: { tone: "ok" | "err"; text: string } | null;
  onDiscard: () => void;
  saveLabel?: string;
  disabled?: boolean;
}) {
  if (!dirty && !status) return null;
  return (
    <div className={`st-savebar${status && !dirty ? ` st-savebar--${status.tone}` : ""}`} role="region" aria-label="Unsaved changes">
      <span className="st-savebar__t" role="status" aria-live="polite">
        {status ? status.text : (text ?? "You have unsaved changes")}
      </span>
      {dirty ? (
        <>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onDiscard} disabled={pending}>
            Discard
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending || disabled}>
            {saveLabel}
          </button>
        </>
      ) : null}
    </div>
  );
}

/** The one line a read-only reader sees at the top: same page, controls greyed. */
export function ReadOnlyNote({ children }: { children: ReactNode }) {
  return (
    <p className="st-readonly" role="note">
      <LockGlyph />
      <span>{children}</span>
    </p>
  );
}

/** An info line under a card (what a menu holds, a tip): the read-only note's look with an ⓘ. */
export function SettingsNote({ children }: { children: ReactNode }) {
  return (
    <p className="st-readonly st-readonly--info" role="note">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 7.25v4M8 4.75v.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <span>{children}</span>
    </p>
  );
}

/** A muted sentence at the end of the column. */
export function Footnote({ children }: { children: ReactNode }) {
  return <p className="st-foot">{children}</p>;
}

const AVATAR_TONES = ["accent", "warn", "ok", "info"] as const;

/** A round avatar with initials; `seed` (an id or email) picks one of a few tones, the same every time. */
export function Avatar({ initials, seed, muted }: { initials: string; seed?: string; muted?: boolean }) {
  let h = 0;
  for (const c of seed ?? initials) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const tone = muted ? "muted" : AVATAR_TONES[h % AVATAR_TONES.length];
  return (
    <span className={`st-av st-av--${tone}`} aria-hidden="true">
      {initials}
    </span>
  );
}

/** A person in a table cell or a feed row: avatar, name, and a muted line (their email). */
export function Person({ initials, seed, name, sub, muted }: { initials: string; seed?: string; name: ReactNode; sub?: ReactNode; muted?: boolean }) {
  return (
    <span className="st-person">
      <Avatar initials={initials} seed={seed} muted={muted} />
      <span className="st-person__t">
        <span className="st-person__n">{name}</span>
        {sub ? <span className="st-person__s">{sub}</span> : null}
      </span>
    </span>
  );
}

/** A plain table inside a card: header row tinted, rows split by hairlines. */
export function SettingsTable({ label, head, id, children }: { label: string; head: ReactNode; id?: string; children: ReactNode }) {
  return (
    <div className="st-table-wrap">
      <table id={id} className="st-table" aria-label={label}>
        <thead>{head}</thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** The polite line a page's results go to (never a toast); `status` null keeps it empty but present. */
export function StatusLine({ status }: { status: { tone: "ok" | "err" | ""; text: string } | null }) {
  return (
    <span className={`st-status${status?.tone ? ` st-status--${status.tone}` : ""}`} role="status" aria-live="polite">
      {status?.text ?? ""}
    </span>
  );
}

/** A card of placeholder rows while its content loads; `label` is read out instead. */
export function SettingsSkeleton({ label, rows = 5 }: { label: string; rows?: number }) {
  return (
    <section className="st-card" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="st-bone-row" aria-hidden="true">
          <span className="st-bone st-bone--av" />
          <span className="st-bone" />
        </div>
      ))}
    </section>
  );
}

/** An empty card body: an icon, a title, one line and an optional action. */
export function SettingsEmpty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="st-empty">
      <b>{title}</b>
      {children ? <p>{children}</p> : null}
      {action ? <div className="st-empty__a">{action}</div> : null}
    </div>
  );
}

/** A read-only mono value with a plain Copy button, for a SettingRow's control (a slug, an id, a URL). */
export function CopyField({ id, value, label, wide }: { id?: string; value: string; label: string; wide?: boolean }) {
  return (
    <>
      <div className={`st-input st-input--mono${wide ? "" : " st-input--copy"}`}>
        <input id={id} value={value} readOnly spellCheck={false} aria-label={label} onFocus={(e) => e.currentTarget.select()} />
      </div>
      <CopyAction text={() => value} ariaLabel={`Copy ${label}`} textOnly />
    </>
  );
}
