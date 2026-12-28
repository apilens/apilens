import type { ReactNode } from "react";
import { Notice } from "./notice";
import "./states.css";

/**
 * The shared page states (#1051): one empty, one loading and one error state, so every page says
 * "nothing here", "loading" and "that failed" the same way. Tokens from tokens.css only.
 *
 * - EmptyState: a status line (`role="status"`) with an optional next step in `children`.
 * - ErrorState: an alert (`role="alert"`): `text`, then "Try again" linking `href` (the page again).
 * - LoadingState: skeleton blocks for a page's content while it loads (`aria-busy`), named by
 *   `label` for assistive tech; `variant` picks the shape (a table's rows, a settings form's cards,
 *   or a dashboard's tiles and chart). Every section's `loading.tsx` renders one.
 * - StateBox: the same news for a page that has nothing else to show: a bordered box with an icon,
 *   a title, one line and an optional action, centred in the room it is given.
 */
export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <Notice className="ps-note">
      <p>{children}</p>
    </Notice>
  );
}

export function ErrorState({ text, href }: { text: ReactNode; href?: string }) {
  return (
    <Notice tone="error" className="ps-note">
      <p>
        {text}
        {href ? (
          <>
            {" "}
            <a className="cp-link" href={href}>
              Try again
            </a>
          </>
        ) : null}
      </p>
    </Notice>
  );
}

export function LoadingState({ label, variant = "rows" }: { label: string; variant?: "rows" | "form" | "dashboard" }) {
  return (
    <div className="ps-loading" aria-busy="true" aria-live="polite" data-variant={variant}>
      <p className="ps-sr">{label}</p>
      {variant === "dashboard" ? (
        <>
          <div className="ps-tiles">
            <span className="ps-block ps-tile" />
            <span className="ps-block ps-tile" />
            <span className="ps-block ps-tile" />
            <span className="ps-block ps-tile" />
          </div>
          <span className="ps-block ps-chart" />
        </>
      ) : variant === "form" ? (
        <>
          <span className="ps-block ps-card" />
          <span className="ps-block ps-card ps-card--short" />
        </>
      ) : (
        <div className="ps-rows">
          {Array.from({ length: 8 }, (_, i) => (
            <span key={i} className="ps-block ps-row" />
          ))}
        </div>
      )}
    </div>
  );
}

export interface StateBoxProps {
  icon: ReactNode;
  title: string;
  text: string;
  /** An error is announced at once (`role="alert"`), anything else politely. */
  tone?: "neutral" | "error";
  /** The four corner marks of a page nobody has used yet (Figma 647:2557). */
  marks?: boolean;
  action?: ReactNode;
}

export function StateBox({ icon, title, text, tone = "neutral", marks = false, action }: StateBoxProps) {
  return (
    <div className="ps-boxwrap">
      <div className={`ps-box ps-box--${tone}`} role={tone === "error" ? "alert" : "status"}>
        {marks ? <span className="ps-box__marks" aria-hidden="true" /> : null}
        <span className="ps-box__icon" aria-hidden="true">
          {icon}
        </span>
        <h2 className="ps-box__title">{title}</h2>
        <p className="ps-box__text">{text}</p>
        {action}
      </div>
    </div>
  );
}
