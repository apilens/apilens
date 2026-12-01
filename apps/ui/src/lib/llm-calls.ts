// LLM calls in the request drawer (ADR 0011): how a call's model, tokens and cost read on the
// Timeline chip and in its detail. Pure helpers, unit-tested in llm-calls.test.ts.
import type { LlmCall, LlmCallsSummary, LlmUsage } from "./identity";

/** Nano-USD as dollars: `$0.0111`, `$0.123`, `$1.24`, `<$0.0001` for a non-zero cost too small to show, `—` when unknown. */
export function formatCost(nusd: number | null | undefined): string {
  if (nusd === null || nusd === undefined || !Number.isFinite(nusd)) return "—";
  const usd = nusd / 1e9;
  if (usd === 0) return "$0";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.1) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A token count: `410`, `3.2k`, `1.25M`. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
}

/** Input tokens of every bucket: uncached, cache reads and writes, audio, image. */
export function inputTokens(u: LlmUsage): number {
  return u.input + u.cache_read + u.cache_write_5m + u.cache_write_1h + u.audio_in + u.image_in;
}

/** Output tokens of every bucket: output, reasoning, audio. */
export function outputTokens(u: LlmUsage): number {
  return u.output + u.reasoning + u.audio_out;
}

/** The model that answered, else the one asked for. */
export function callModel(c: Pick<LlmCall, "response_model" | "request_model">): string {
  return c.response_model || c.request_model;
}

/** The Timeline chip next to the call's model: `3.2k→410 · $0.0111` (`~` marks estimated tokens), or the error of a call that used none. */
export function chipText(c: LlmCall): string {
  // A call that failed before using any tokens reads by its error.
  if (c.status === "error" && !inputTokens(c.usage) && !outputTokens(c.usage)) return c.error_type || "failed";
  const est = c.usage_estimated ? "~" : "";
  return `${est}${formatTokens(inputTokens(c.usage))}→${est}${formatTokens(outputTokens(c.usage))} · ${formatCost(c.cost_nusd)}`;
}

/** The Timeline head: `2 AI calls · $0.0123 · 41% of time`, with unpriced calls said, not hidden. */
export function summaryText(s: LlmCallsSummary): string {
  const calls = `${s.calls} AI ${s.calls === 1 ? "call" : "calls"}`;
  const cost = s.unpriced_calls === s.calls ? "price unknown" : formatCost(s.cost_nusd) + (s.unpriced_calls ? ` + ${s.unpriced_calls} unpriced` : "");
  const share = s.ai_share > 0 ? ` · ${Math.round(s.ai_share * 100)}% of time` : "";
  return `${calls} · ${cost}${share}`;
}

/** Why a cost reads as it does, for the detail's Cost row. */
export function costNote(c: Pick<LlmCall, "cost_source">): string {
  switch (c.cost_source) {
    case "provider":
      return "as the gateway reported it";
    case "catalog":
      return "list price";
    case "approximate":
      return "list price of the same model at its first-party provider";
    default:
      return "this model’s price is unknown";
  }
}

/** The token buckets a call used, labelled, zero buckets left out. */
export function tokenRows(u: LlmUsage): [string, number][] {
  const rows: [string, number][] = [
    ["Input", u.input],
    ["Cache read", u.cache_read],
    ["Cache write (5 min)", u.cache_write_5m],
    ["Cache write (1 h)", u.cache_write_1h],
    ["Output", u.output],
    ["Reasoning", u.reasoning],
    ["Audio in", u.audio_in],
    ["Audio out", u.audio_out],
    ["Image in", u.image_in],
  ];
  return rows.filter(([, n]) => n > 0);
}
