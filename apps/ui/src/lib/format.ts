/**
 * The one percentage formatter (#973, decision D1 in #963). Every share,
 * rate and ratio in the UI renders through `formatPercent`, so the same
 * number never shows as `13%` on one page and `12.5%` on another.
 */

/** `n` out of `of` as a ratio (0 when `of` is 0), the input `formatPercent` takes. */
export const ratio = (n: number, of: number): number => (of > 0 ? n / of : 0);

/**
 * A ratio (`0.125` is 12.5%) as a percentage with `digits` decimals (one by default):
 * `0%` for zero, `<0.1%` for a tiny non-zero value, `12.5%`, `25.0%`, `100.0%`.
 */
export function formatPercent(value: number, { digits = 1 }: { digits?: number } = {}): string {
  if (!Number.isFinite(value) || value <= 0) return "0%";
  const pct = value * 100;
  const smallest = 10 ** -digits;
  if (pct < smallest) return `<${smallest.toFixed(digits)}%`;
  return `${pct.toFixed(digits)}%`;
}

/** A byte count: `0 B`, `512 B`, `1.5 KB`, `12 MB` (1 KB = 1024 B). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  if (u === 0) return `${Math.round(v)} B`;
  const text = v < 10 ? v.toFixed(1) : String(Math.round(v));
  return `${text.replace(/\.0$/, "")} ${units[u]}`;
}

/** A span of seconds as people read it: `45 s`, `12 min`, `3 h 20 min`, `2 d 4 h`. */
export function formatSpan(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** A latency in milliseconds: `<1 ms`, `42 ms`, `1.24 s`, `12.5 s`. */
export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1) return "<1 ms";
  if (ms < 999.5) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  return `${s < 10 ? s.toFixed(2) : s.toFixed(1)} s`;
}
