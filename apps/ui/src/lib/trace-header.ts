// What the trace page's header says beside its title, in plain words: how long ago it started, who
// called (a browser or a tool, from the user agent), and the browser page's web vitals rated as the
// web vitals program rates them.

/** "just now", "5 min ago", "2 hr ago", "3 days ago"; the absolute time stays in the tooltip. */
export function relativeTime(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} ${d === 1 ? "day" : "days"} ago`;
  const mo = Math.round(d / 30);
  if (mo < 12) return `${mo} ${mo === 1 ? "month" : "months"} ago`;
  const y = Math.round(d / 365);
  return `${y} ${y === 1 ? "year" : "years"} ago`;
}

const BROWSERS: [RegExp, string][] = [
  [/Edg\/(\d+)/, "Edge"],
  [/OPR\/(\d+)/, "Opera"],
  [/Firefox\/(\d+)/, "Firefox"],
  [/Chrome\/(\d+)/, "Chrome"],
  [/Version\/(\d+)[\d.]* .*Safari\//, "Safari"],
];

/**
 * Who called, from a user agent: a browser and its major version (`Firefox 139`), else the tool's
 * own name and version (`curl 8.14.1`, `python-httpx 0.28.1`), else the start of the string.
 */
export function clientLabel(ua: string): string {
  const u = ua.trim();
  if (!u) return "";
  for (const [re, name] of BROWSERS) {
    const m = re.exec(u);
    if (m) return `${name} ${m[1]}`;
  }
  const tool = /^([A-Za-z][\w.-]*)\/([\w.-]+)/.exec(u);
  if (tool) return `${tool[1]} ${tool[2]}`;
  return u.length > 40 ? `${u.slice(0, 40)}…` : u;
}

export type VitalName = "LCP" | "INP" | "CLS" | "FCP" | "TTFB";
export type VitalRating = "good" | "fair" | "poor";

/** The thresholds of each vital: up to `good` is good, over `poor` is poor (ms; CLS a score). */
const THRESHOLDS: Record<VitalName, { good: number; poor: number }> = {
  LCP: { good: 2500, poor: 4000 },
  FCP: { good: 1800, poor: 3000 },
  INP: { good: 200, poor: 500 },
  CLS: { good: 0.1, poor: 0.25 },
  TTFB: { good: 800, poor: 1800 },
};

export function vitalRating(name: VitalName, value: number): VitalRating {
  const t = THRESHOLDS[name];
  return value <= t.good ? "good" : value > t.poor ? "poor" : "fair";
}

/** A vital's value as it reads: `2.1 s`, `180 ms`, `0.05` for CLS. */
export function vitalValue(name: VitalName, value: number): string {
  if (name === "CLS") return value.toFixed(2);
  return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
}

/** The vitals in the order they happen on a page load. */
export const VITAL_ORDER: readonly VitalName[] = ["TTFB", "FCP", "LCP", "INP", "CLS"];
