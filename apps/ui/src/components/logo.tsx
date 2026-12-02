// APILens logo as on apilens.ai: the eagle mark (a transparent image, exported at several widths
// and chosen by srcSet, one file per theme; CSS shows the right one, app.css) beside the word
// "APILens" set live in Space Grotesk Bold with tight tracking (`.brand-word`), not an image, so it
// is crisp at any size and follows the theme's ink.

const EAGLE = [64, 96, 128, 192];

function Themed({ name, widths, w, h, alt = "" }: { name: string; widths: number[]; w: number; h: number; alt?: string }) {
  const set = (theme: string) => widths.map((x) => `/brand/${name}-${theme}-${x}.png ${x}w`).join(", ");
  const fallback = (theme: string) => `/brand/${name}-${theme}-${widths[widths.length - 1]}.png`;
  return (
    <>
      <img src={fallback("dark")} srcSet={set("dark")} sizes={`${w}px`} alt={alt} width={w} height={h} decoding="async" className="brand-art brand-art--on-dark" />
      <img src={fallback("light")} srcSet={set("light")} sizes={`${w}px`} alt="" aria-hidden="true" width={w} height={h} decoding="async" className="brand-art brand-art--on-light" />
    </>
  );
}

/** The word, sized by its font size in px. */
const Word = ({ size, label }: { size: number; label?: boolean }) => (
  <span className="brand-word" style={{ fontSize: size }} {...(label ? { role: "img", "aria-label": "APILens" } : { "aria-hidden": true })}>
    APILens
  </span>
);

/**
 * - `wordmark`: the word only (expanded sidebar). `height` is its font size.
 * - `icon`: the eagle only (collapsed rail, top bar).
 * - `lockup`: eagle + word (auth screens). `height` is the eagle's; the word is 0.64 of it (the
 *   site's 28px mark to 18px text), 12px apart at that size.
 */
export function Logo({ variant = "lockup", height }: { variant?: "wordmark" | "icon" | "lockup"; height?: number }) {
  if (variant === "icon") return <Themed name="eagle" widths={EAGLE} w={32} h={31} alt="APILens" />;
  if (variant === "wordmark") return <Word size={height ?? 18} label />;
  const eh = height ?? 28;
  return (
    <span className="brand-lockup" role="img" aria-label="APILens" style={{ gap: Math.round(eh * 0.43) }}>
      <Themed name="eagle" widths={EAGLE} w={eh} h={Math.round(eh * 0.97)} />
      <Word size={Math.round(eh * 0.64)} />
    </span>
  );
}
