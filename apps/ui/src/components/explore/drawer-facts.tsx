import type { ReactNode } from "react";

/** One fact of a drawer's facts column: a small muted label over its value. */
export interface DrawerFact {
  label: string;
  /** "" (or null) shows a faint dash. */
  value: ReactNode;
  /** The whole value, when the column may cut it. */
  title?: string;
  /** Numbers, times and ids read in mono (Figma 111:8517). */
  mono?: boolean;
  /** Wraps instead of being cut (an id). */
  wrap?: boolean;
  tone?: "error";
  /** After the value, on its line (a copy button). */
  after?: ReactNode;
}

/**
 * The facts column of a drawer (Figma 5.1 Final · Request drawer, Request facts 111:8517), the left
 * section beside its content: Explore's request drawer and the Traces list's trace drawer. Each fact
 * is a muted label over its value, cut with an ellipsis; on phones they wrap in two columns above
 * the content (explore.css).
 */
export function DrawerFacts({ facts, label, busy }: { facts: readonly DrawerFact[]; label: string; busy?: boolean }) {
  return (
    <dl className="exd-facts" aria-label={label} aria-busy={busy || undefined}>
      {facts.map((f) => (
        <div key={f.label} className={`exd-fact${f.mono ? " is-mono" : ""}${f.wrap ? " is-wrap" : ""}${f.tone === "error" ? " is-error" : ""}`}>
          <dt>{f.label}</dt>
          <dd title={f.title || undefined}>
            {f.value === "" || f.value === null || f.value === undefined ? <span className="exl-faint">–</span> : f.value}
            {f.after}
          </dd>
        </div>
      ))}
    </dl>
  );
}
