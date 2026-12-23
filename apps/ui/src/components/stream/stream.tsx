import Link from "next/link";
import type { ReactNode } from "react";
import "./stream.css";

/**
 * The title band of a list page: the title with its count beside it, controls on the right, and
 * view tabs (when the page has them) on the bottom edge with more controls at their right.
 */
export function StreamHead({ title, count, lead, tabs, actions, tabActions }: { title: string; count?: number; lead?: string; tabs?: ReactNode; actions?: ReactNode; tabActions?: ReactNode }) {
  return (
    <header className={`st-head${tabs ? " st-head--tabs" : ""}`}>
      <div className="st-head__row">
        <div className="st-head__title">
          <h1>{title}</h1>
          {count === undefined ? null : <span className="st-count">{count}</span>}
          {lead ? <p>{lead}</p> : null}
        </div>
        {actions ? <div className="st-head__actions">{actions}</div> : null}
      </div>
      {tabs ? (
        <div className="st-head__tabrow">
          {tabs}
          {tabActions ? <div className="st-head__actions">{tabActions}</div> : null}
        </div>
      ) : null}
    </header>
  );
}

/** View tabs: each a link, the current one marked for assistive tech and drawn with an underline. */
export function StreamTabs({ label, tabs }: { label: string; tabs: { key: string; text: string; href: string; current: boolean; count?: number }[] }) {
  return (
    <nav className="st-tabs" aria-label={label}>
      {tabs.map((t) => (
        <Link key={t.key} href={t.href} aria-current={t.current ? "page" : undefined}>
          {t.text}
          {t.count === undefined ? null : <span className="st-tabs__count">{t.count}</span>}
        </Link>
      ))}
    </nav>
  );
}

type Option = { key: string; text: string; href: string; current: boolean };

/**
 * One choice of a filter (environment, source, sort) as a compact menu: `Environment: All`, which
 * opens the options as links. Server rendered, no script; the choice lives in the URL.
 */
export function StreamChoice({ label, options }: { label: string; options: Option[] }) {
  const current = options.find((o) => o.current) ?? options[0];
  return (
    <details className="st-menu">
      <summary aria-label={`${label}: ${current?.text ?? ""}`}>
        <span className="st-menu__label">{label}</span>
        <span className="st-menu__value">{current?.text}</span>
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M3 4.5 6 7.5 9 4.5" />
        </svg>
      </summary>
      <nav className="ah-pop st-menu__list" aria-label={label}>
        {options.map((o) => (
          <Link key={o.key} href={o.href} aria-current={o.current ? "true" : undefined}>
            {o.text}
          </Link>
        ))}
      </nav>
    </details>
  );
}

/** A short choice drawn inline as segments (time range): every option is one click away. */
export function StreamSegments({ label, options }: { label: string; options: Option[] }) {
  return (
    <nav className="st-seg" aria-label={label}>
      {options.map((o) => (
        <Link key={o.key} href={o.href} aria-current={o.current ? "true" : undefined}>
          {o.text}
        </Link>
      ))}
    </nav>
  );
}

const initials = (name: string) =>
  name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join("");

/** Who has it: initials with the name on hover. Nothing when no one does. */
export function StreamAssignee({ name }: { name: string | null | undefined }) {
  if (!name) return <span className="st-sr-text">Unassigned</span>;
  return (
    <span className="st-who" title={`Assigned to ${name}`}>
      <span className="st-avatar" aria-hidden="true">
        {initials(name)}
      </span>
      <span className="st-sr-text">Assigned to {name}</span>
    </span>
  );
}

/** A small bar chart of counts, scaled to its own highest value; empty buckets show as a baseline. */
export function StreamSpark({ values, label }: { values: readonly number[]; label: string }) {
  const W = 120;
  const H = 28;
  if (values.length < 2) return <span className="st-quiet">–</span>;
  const max = Math.max(1, ...values);
  const step = W / values.length;
  const bw = Math.max(1, step - 1);
  return (
    <svg className="st-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} />
      {values.map((v, i) =>
        v > 0 ? <rect key={i} x={(i * step).toFixed(2)} width={bw.toFixed(2)} y={(H - 1 - Math.max(2, (v / max) * (H - 2))).toFixed(2)} height={Math.max(2, (v / max) * (H - 2)).toFixed(2)} rx="0.5" /> : null,
      )}
    </svg>
  );
}
