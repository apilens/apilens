// Masking a secret on screen (Connect an app's ingest key, Datadog-style): the key's prefix and
// last five characters stay readable so people can tell keys apart; the middle is dots.

const DOTS = "•".repeat(16);

/** `apl_live_WMYZ…tWiwM` → `apl_live_••••••••••••••••tWiwM`; short values become dots only. */
export function maskSecret(secret: string): string {
  const prefix = /^[a-z]+_[a-z]+_/.exec(secret)?.[0] ?? "";
  if (secret.length <= prefix.length + 8) return "•".repeat(secret.length);
  return `${prefix}${DOTS}${secret.slice(-5)}`;
}
