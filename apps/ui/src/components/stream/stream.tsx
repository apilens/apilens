import Link from "next/link";
import type { ReactNode } from "react";
import "./stream.css";

/** The title band of a list page, with its view tabs on the bottom edge. */
export function StreamHead({ title, lead, tabs, actions }: { title: string; lead?: string; tabs?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="st-head">
      <div className="st-head__row">
        <div>
          <h1>{title}</h1>
          {lead ? <p>{lead}</p> : null}
        </div>
        {actions}
      </div>
      {tabs}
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

/** A segmented choice of links (environment, range, sort), the current one highlighted. */
export function StreamChoice({ label, options }: { label: string; options: { key: string; text: string; href: string; current: boolean }[] }) {
  return (
    <span className="st-choice">
      <span className="st-label">{label}</span>{" "}
      <nav className="st-seg" aria-label={label}>
        {options.map((o) => (
          <Link key={o.key} href={o.href} aria-current={o.current ? "true" : undefined}>
            {o.text}
          </Link>
        ))}
      </nav>
    </span>
  );
}

const initials = (name: string) =>
  name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join("");

/** Who has it: initials and a name, or a dashed empty circle. */
export function StreamAssignee({ name }: { name: string | null | undefined }) {
  if (!name) {
    return (
      <span className="st-who" title="Unassigned">
        <span className="st-avatar st-avatar--none" aria-hidden="true" />
        <span className="st-sr-text">Unassigned</span>
      </span>
    );
  }
  return (
    <span className="st-who" title={name}>
      <span className="st-avatar" aria-hidden="true">
        {initials(name)}
      </span>
      {name}
    </span>
  );
}

/** A small area sparkline of counts, scaled to its own highest value. */
export function StreamSpark({ values, label }: { values: readonly number[]; label: string }) {
  const W = 96;
  const H = 24;
  if (values.length < 2) return <span className="st-when">–</span>;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${(H - 1 - (v / max) * (H - 2)).toFixed(1)}`);
  return (
    <svg className="st-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <path d={`M0,${H} L${pts.join(" L")} L${W},${H} Z`} />
      <polyline points={pts.join(" ")} />
    </svg>
  );
}
