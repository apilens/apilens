// LLM calls (ADR 0011): how a call's model, tokens and cost read on the request drawer's
// Timeline chip and in its detail, and a user's AI spend in the Consumers table. Pure helpers, unit-tested in llm-calls.test.ts.
import type { AiSpend, LlmCall, LlmCallsSummary, LlmUsage } from "./identity";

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

/** A token count: `410`, `3.2k`, `48k`, `1.25M`. The unit is chosen after rounding, so 9,999 reads `10k`, not `10.0k`. */
export function formatTokens(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  if (v < 1000) return String(v);
  const k1 = Number((v / 1000).toFixed(1));
  if (k1 < 10) return `${k1}k`;
  const k0 = Math.round(v / 1000);
  if (k0 < 1000) return `${k0}k`;
  const m2 = Number((v / 1_000_000).toFixed(2));
  if (m2 < 10) return `${m2}M`;
  return `${Number((v / 1_000_000).toFixed(1))}M`;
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

/**
 * The Timeline chip next to the call's model, kept short so it is never cut: the cost (`~` when
 * the tokens are estimated), or the error of a call that failed before using any tokens. The
 * tokens are in the chip's title and the call's detail.
 */
export function chipText(c: LlmCall): string {
  if (c.status === "error" && !inputTokens(c.usage) && !outputTokens(c.usage)) return c.error_type || "failed";
  return `${c.usage_estimated ? "~" : ""}${formatCost(c.cost_nusd)}`;
}

/** The chip in words, for its title and for screen readers: `3.2k tokens in, 410 out, $0.0111`. */
export function chipLabel(c: LlmCall): string {
  const tokens = `${formatTokens(inputTokens(c.usage))} tokens in, ${formatTokens(outputTokens(c.usage))} out`;
  const cost = c.cost_nusd === null ? "price unknown" : formatCost(c.cost_nusd);
  const parts = [c.status === "error" ? `failed: ${c.error_type || "error"}` : "", tokens, cost, c.usage_estimated ? ESTIMATED_NOTE : ""];
  return parts.filter(Boolean).join(", ");
}

/** Why a call's tokens are estimated (chip title and detail). */
export const ESTIMATED_NOTE = "tokens estimated from the text: the provider reported no usage for this stream";

/** The Timeline head: `2 AI calls · $0.0123 · 41% of time`, with unpriced calls said, not hidden. */
export function summaryText(s: LlmCallsSummary): string {
  const calls = `${s.calls} AI ${s.calls === 1 ? "call" : "calls"}`;
  const cost = s.unpriced_calls === s.calls ? "price unknown" : formatCost(s.cost_nusd) + (s.unpriced_calls ? ` + ${s.unpriced_calls} unpriced` : "");
  const pct = Math.round(s.ai_share * 100);
  const share = s.ai_share > 0 ? ` · ${pct < 1 ? "<1" : pct}% of time` : "";
  return `${calls} · ${cost}${share}`;
}

type CostFields = Pick<LlmCall, "cost_nusd" | "cost_source"> & Partial<Pick<LlmCall, "cost_approximate" | "unpriced_reason" | "missing_bucket">>;

/** A bucket the API names (`output`, `cache_write_5m`, `unit:image`) as the Cost row says it. */
function bucketText(bucket: string): string {
  if (bucket.startsWith("unit:")) return `per ${bucket.slice(5).replaceAll("_", " ")}`;
  const names: Record<string, string> = { cache_write_5m: "5 min cache write", cache_write_1h: "1 h cache write", audio_in: "audio input", audio_out: "audio output", image_in: "image input" };
  return `for ${names[bucket] ?? bucket.replaceAll("_", " ")} tokens`;
}

/** A tier the API names (`above_200k/batch`, `base/priority`) as the Cost row says it. */
function tierText(tier: string): string {
  const [pricing = "base", service = "standard"] = tier.split("/");
  const context = pricing === "base" ? "" : `the ${pricing.replaceAll("_", " ")} tier`;
  if (!context) return service === "standard" ? "the standard tier" : `the ${service} service tier`;
  return service === "standard" ? context : `${context} (${service})`;
}

/** The detail's Cost row: `$0.0103 · list price`, or why the price is unknown (never $0.00 for unknown). */
export function costText(c: CostFields): string {
  if (c.cost_nusd !== null) return `${formatCost(c.cost_nusd)} · ${costNote(c)}`;
  if (c.unpriced_reason === "no_rate" && c.missing_bucket?.startsWith("tier:")) return `Unknown: no price for ${tierText(c.missing_bucket.slice(5))}`;
  if (c.unpriced_reason === "no_rate" && c.missing_bucket) return `Unknown: no rate ${bucketText(c.missing_bucket)}`;
  if (c.unpriced_reason === "no_usage") return "Unknown: the provider reported no usage";
  return "Unknown: no price for this model";
}

/** Why a cost reads as it does, for the detail's Cost row. */
export function costNote(c: Pick<LlmCall, "cost_source"> & Partial<Pick<LlmCall, "cost_approximate">>): string {
  switch (c.cost_source) {
    case "provider":
      return "as the gateway reported it";
    case "catalog":
      return "list price";
    case "approximate":
      return "list price of the same model at its first-party provider";
    case "failed":
      return "failed with no usage, nothing to pay";
    case "override":
      return c.cost_approximate
        ? "your project’s own price, on the list price of the same model at its first-party provider"
        : "your project’s own price (AI pricing settings)";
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

/**
 * A consumer’s AI spend in the Consumers table: its cost in cents so the column lines up
 * (`$1.24`, `<$0.01`), its share of every consumer’s (`38%`), how many calls had no known price
 * (`+2 unpriced`, shown, since the cost leaves them out), and `—` when it made no AI calls.
 */
export function spendCell(
  spend: AiSpend | undefined,
  total: AiSpend | undefined,
): { text: string; share: string; unpriced: string; title: string } {
  if (!spend || spend.calls === 0) return { text: "—", share: "", unpriced: "", title: "No AI calls in this range" };
  const priced = spend.calls - spend.unpriced_calls;
  const usd = spend.cost_nusd / 1e9;
  const text =
    priced === 0 ? "unpriced" : usd === 0 ? "$0.00" : usd < 0.01 ? "<$0.01" : `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const pct = total && total.cost_nusd > 0 ? Math.min((spend.cost_nusd / total.cost_nusd) * 100, 100) : 0;
  const share = priced === 0 || !total?.cost_nusd ? "" : pct < 1 ? "<1%" : `${Math.round(pct)}%`;
  const unpriced = priced > 0 && spend.unpriced_calls > 0 ? `+${spend.unpriced_calls} unpriced` : "";
  const calls = `${spend.calls} AI ${spend.calls === 1 ? "call" : "calls"}, ${formatTokens(spend.input_tokens)} tokens in, ${formatTokens(spend.output_tokens)} out`;
  return { text, share, unpriced, title: spend.unpriced_calls ? `${calls}; ${spend.unpriced_calls} unpriced, not in the cost` : calls };
}
