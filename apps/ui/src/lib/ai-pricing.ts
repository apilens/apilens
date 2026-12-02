// Project settings → AI pricing (ADR 0011, plan P9.1): the project's own LLM prices. A discount
// takes a percent off the list price; a price sets the project's own per-bucket rates, which also
// price custom and self-hosted models the catalog does not know. Both apply from a UTC day, at
// read time, everywhere a cost is shown. Pure helpers, unit-tested in ai-pricing.test.ts; safe in
// Client Components.
import type { LlmPriceOverride, LlmPriceOverrideBody, PriceRates } from "./identity";
import { projectHref } from "./routes";

/** The settings section's slug: `/project/<project>/settings/ai-pricing`. */
export const AI_PRICING_SECTION = "ai-pricing";

/** The AI pricing settings, with the add form open on `provider`/`model` when given ("Set price"). */
export function aiPricingHref(project: string, prefill?: { provider?: string; model?: string }): string {
  const base = projectHref(project, "settings", AI_PRICING_SECTION);
  const q = new URLSearchParams();
  if (prefill?.provider) q.set("provider", prefill.provider);
  if (prefill?.model) q.set("model", prefill.model);
  const s = q.toString();
  return s ? `${base}?${s}#ap-form` : base;
}

/** The token buckets an override prices, in the form's order, with what an empty one falls back to. */
export const BUCKETS: readonly { key: Exclude<keyof PriceRates, "units">; label: string; fallback: string }[] = [
  { key: "input", label: "Input", fallback: "" },
  { key: "output", label: "Output", fallback: "" },
  { key: "cache_read", label: "Cache read", fallback: "bills as input" },
  { key: "cache_write_5m", label: "Cache write (5 min)", fallback: "bills as input" },
  { key: "cache_write_1h", label: "Cache write (1 h)", fallback: "bills as a 5 min write" },
  { key: "reasoning", label: "Reasoning", fallback: "bills as output" },
  { key: "audio_in", label: "Audio in", fallback: "bills as input" },
  { key: "audio_out", label: "Audio out", fallback: "bills as output" },
  { key: "image_in", label: "Image in", fallback: "bills as input" },
];
export type BucketKey = (typeof BUCKETS)[number]["key"];

/** The operations an override can be narrowed to; "" is any. */
export const OPERATIONS: readonly { value: string; label: string }[] = [
  { value: "", label: "Any operation" },
  { value: "chat", label: "Chat and completions" },
  { value: "embeddings", label: "Embeddings" },
  { value: "image_generation", label: "Image generation" },
  { value: "audio_transcription", label: "Audio transcription" },
  { value: "audio_speech", label: "Speech" },
  { value: "rerank", label: "Rerank" },
];

export const MAX_NOTE = 200;
export const MAX_PROVIDER = 64;
export const MAX_MODEL = 256;
/** The highest rate the API takes, USD per million tokens (or per unit). */
export const MAX_RATE = 1_000_000;

/** What the add and edit form holds: numbers as typed, so a half-typed value is never lost. */
export interface PriceDraft {
  provider: string;
  model: string;
  operation: string;
  kind: "discount" | "price";
  discount_pct: string;
  rates: Record<BucketKey, string>;
  effective_from: string;
  note: string;
}

export type PriceField = "provider" | "model" | "operation" | "discount_pct" | "effective_from" | "note" | "rates" | BucketKey;
export type PriceErrors = Partial<Record<PriceField, string>>;

const emptyRates = (): Record<BucketKey, string> => Object.fromEntries(BUCKETS.map((b) => [b.key, ""])) as Record<BucketKey, string>;

/**
 * A new override: a price for `provider`/`model` when "Set price" named a model the catalog has
 * no price for, else a discount, which is what an override most often is (a negotiated rate).
 */
export function newPriceDraft(prefill: { provider?: string; model?: string } = {}): PriceDraft {
  const provider = (prefill.provider ?? "").trim().toLowerCase().slice(0, MAX_PROVIDER);
  const model = (prefill.model ?? "").trim().toLowerCase().slice(0, MAX_MODEL);
  return {
    provider,
    model,
    operation: "",
    kind: model ? "price" : "discount",
    discount_pct: "",
    rates: emptyRates(),
    effective_from: "",
    note: "",
  };
}

const num = (v: number | undefined) => (v === undefined ? "" : String(Number(v.toFixed(9))));

/** The form of a saved override, for editing. */
export function priceDraftOf(o: LlmPriceOverride): PriceDraft {
  const rates = emptyRates();
  for (const b of BUCKETS) rates[b.key] = num(o.rates?.[b.key]);
  return {
    provider: o.provider,
    model: o.model,
    operation: o.operation,
    kind: o.kind,
    discount_pct: o.discount_pct === null ? "" : num(o.discount_pct),
    rates,
    effective_from: o.effective_from ?? "",
    note: o.note,
  };
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `s` is a real calendar day from 2000 to 2100, as YYYY-MM-DD. */
export function isDay(s: string): boolean {
  const m = DAY.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return y >= 2000 && y <= 2100 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Checks a draft the way the API does and builds the request body, or says what to fix by field:
 * a provider; a discount of more than 0 and at most 100 percent; a price with a model and at least
 * one rate, each from 0 to 1,000,000 USD per million tokens; an optional day.
 */
export function checkPriceDraft(d: PriceDraft): { ok: true; body: LlmPriceOverrideBody } | { ok: false; errors: PriceErrors } {
  const errors: PriceErrors = {};
  const provider = d.provider.trim().toLowerCase();
  const model = d.model.trim().toLowerCase();
  const note = d.note.trim();
  if (provider === "" || provider.length > MAX_PROVIDER) errors.provider = "Enter the provider as the SDK reports it, such as openai or selfhosted.";
  if (model.length > MAX_MODEL) errors.model = `Keep the model under ${MAX_MODEL} characters.`;
  if (note.length > MAX_NOTE) errors.note = `Keep the note under ${MAX_NOTE} characters.`;
  const from = d.effective_from.trim();
  if (from !== "" && !isDay(from)) errors.effective_from = "Enter a day as YYYY-MM-DD, or leave it empty for all history.";
  const body: LlmPriceOverrideBody = { provider, kind: d.kind };
  if (model) body.model = model;
  if (d.operation) body.operation = d.operation;
  if (from) body.effective_from = from;
  if (note) body.note = note;
  if (d.kind === "discount") {
    const raw = d.discount_pct.trim();
    const pct = Number(raw);
    if (raw === "" || !Number.isFinite(pct) || pct <= 0 || pct > 100) errors.discount_pct = "Enter a percent more than 0 and at most 100.";
    else body.discount_pct = pct;
  } else {
    if (model === "") errors.model = "A price needs a model. To change every model of a provider, use a discount.";
    const rates: PriceRates = {};
    for (const b of BUCKETS) {
      const raw = d.rates[b.key].trim();
      if (raw === "") continue;
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > MAX_RATE) errors[b.key] = "Enter USD per million tokens, 0 or more.";
      else rates[b.key] = v;
    }
    if (Object.keys(rates).length === 0 && !BUCKETS.some((b) => errors[b.key])) errors.rates = "Enter at least one rate, such as input and output.";
    body.rates = rates;
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, body };
}

/** A rate as USD per million tokens: `$0.15`, `$2.50`, `$0.0375`. */
export function rateText(usd: number): string {
  if (usd === 0) return "$0";
  const digits = usd >= 1 ? 2 : Math.min(6, Math.max(2, 2 - Math.floor(Math.log10(usd))));
  return `$${Number(usd.toFixed(digits)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
}

/** What an override charges, in a line: `18% off list price`, `$0.50 in · $1.00 out per 1M tokens`. */
export function priceText(o: Pick<LlmPriceOverride, "kind" | "discount_pct" | "rates">): string {
  if (o.kind === "discount") {
    if (o.discount_pct === 100) return "Free (100% off list price)";
    return `${Number((o.discount_pct ?? 0).toFixed(4))}% off list price`;
  }
  const r = o.rates ?? {};
  const parts: string[] = [];
  if (r.input !== undefined) parts.push(`${rateText(r.input)} in`);
  if (r.output !== undefined) parts.push(`${rateText(r.output)} out`);
  if (r.cache_read !== undefined) parts.push(`${rateText(r.cache_read)} cache read`);
  const others = BUCKETS.filter((b) => !["input", "output", "cache_read"].includes(b.key) && r[b.key] !== undefined).length;
  const units = Object.keys(r.units ?? {}).length;
  const more = others + units > 0 ? ` (+${others + units} more)` : "";
  return parts.length ? `${parts.join(" · ")} per 1M tokens${more}` : `Own price${more}`;
}

/** What an override applies to: `anthropic · every model`, `openai · gpt-4o · embeddings`. */
export function scopeText(o: Pick<LlmPriceOverride, "provider" | "model" | "operation">): string {
  const op = o.operation ? OPERATIONS.find((x) => x.value === o.operation)?.label.toLowerCase() ?? o.operation : "";
  return [o.provider, o.model || "every model", op].filter(Boolean).join(" · ");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** When an override starts: `From 1 Sep 2026` (a UTC day, the same in every time zone) or `All history`. */
export function fromText(day: string | null): string {
  if (!day || !isDay(day)) return "All history";
  const [y, m, d] = day.split("-").map(Number);
  return `From ${d} ${MONTHS[m - 1]} ${y}`;
}

/** A sentence for an API refusal of an override write. */
export function pricingError(code: string, detail?: string): string {
  switch (code) {
    case "validation_failed":
    case "invalid_request":
    case "bad_request":
      return detail ? `Not accepted: ${detail.replace(/\.$/, "")}.` : "That price wasn’t accepted. Check the fields and try again.";
    case "conflict":
      return "This project already has an override for that provider, model, operation and day. Edit that one instead.";
    case "forbidden":
      return "Only project admins can change AI prices. Ask an admin.";
    case "unauthenticated":
      return "Sign in again to change AI prices.";
    case "not_found":
      return "This override or project no longer exists. Reload the page.";
    case "authz_unavailable":
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}
