import { describe, expect, it } from "vitest";
import type { LlmCall, LlmCallsSummary } from "./identity";
import { chipLabel, chipText, costNote, costText, formatCost, formatTokens, spendCell, summaryText, tokenRows } from "./llm-calls";

const usage = { input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0, reasoning: 0, audio_in: 0, audio_out: 0, image_in: 0 };

export function llmCall(over: Partial<LlmCall> = {}): LlmCall {
  return {
    timestamp: "2026-12-01T10:00:00.100Z",
    app_id: "a",
    span_id: "",
    response_id: "msg_1",
    attribution: "request",
    provider: "anthropic",
    request_model: "claude-sonnet-4-5",
    response_model: "claude-sonnet-4-5-20250929",
    operation: "chat",
    service_tier: "",
    pricing_tier: "",
    usage: { ...usage, input: 1000, cache_read: 2200, output: 400, reasoning: 10 },
    units: 0,
    unit_kind: "",
    cost_nusd: 11_100_000,
    cost_source: "catalog",
    status: "ok",
    error_type: "",
    finish_reason: "end_turn",
    attempt: 1,
    streaming: true,
    usage_estimated: false,
    after_response: false,
    duration_ms: 400,
    ttft_ms: 120,
    tool_calls: [],
    agent_name: "",
    conversation_id: "",
    ...over,
  };
}

describe("formatCost", () => {
  it("reads nano-USD as dollars, never $0.00 for unknown", () => {
    expect(formatCost(11_100_000)).toBe("$0.0111");
    expect(formatCost(123_456_000)).toBe("$0.123");
    expect(formatCost(1_240_000_000)).toBe("$1.24");
    expect(formatCost(2_500_000_000_000)).toBe("$2,500.00");
    expect(formatCost(50)).toBe("<$0.0001");
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(null)).toBe("—");
    expect(formatCost(undefined)).toBe("—");
  });
});

describe("formatTokens", () => {
  it("compacts counts", () => {
    expect(formatTokens(410)).toBe("410");
    expect(formatTokens(3200)).toBe("3.2k");
    expect(formatTokens(48_000)).toBe("48k");
    expect(formatTokens(1_250_000)).toBe("1.25M");
    // The unit follows the rounded value.
    expect(formatTokens(9_999)).toBe("10k");
    expect(formatTokens(999_999)).toBe("1M");
    expect(formatTokens(9_999_999)).toBe("10M");
    expect(formatTokens(1_000)).toBe("1k");
    expect(formatTokens(Number.NaN)).toBe("0");
  });
});

describe("chipText", () => {
  it("is the cost, short enough never to be cut", () => {
    expect(chipText(llmCall())).toBe("$0.0111");
    expect(chipText(llmCall({ usage_estimated: true, cost_nusd: null }))).toBe("~—");
  });
  it("reads a call that failed before using tokens by its error", () => {
    expect(chipText(llmCall({ status: "error", error_type: "rate_limit_error", usage: { ...usage }, cost_nusd: null }))).toBe("rate_limit_error");
  });
  it("says the tokens and cost in words, with every input and output bucket counted", () => {
    expect(chipLabel(llmCall())).toBe("3.2k tokens in, 410 out, $0.0111");
    expect(chipLabel(llmCall({ cost_nusd: null, usage_estimated: true }))).toMatch(/^3.2k tokens in, 410 out, price unknown, tokens estimated/);
    expect(chipLabel(llmCall({ status: "error", error_type: "overloaded_error" }))).toMatch(/^failed: overloaded_error, /);
  });
});

describe("summaryText", () => {
  const s: LlmCallsSummary = { calls: 2, errors: 0, input_tokens: 0, output_tokens: 0, cost_nusd: 12_300_000, unpriced_calls: 0, estimated_calls: 0, ai_time_ms: 410, ai_share: 0.41 };
  it("sums the calls with the AI share of the request's time", () => {
    expect(summaryText(s)).toBe("2 AI calls · $0.0123 · 41% of time");
  });
  it("says unpriced calls rather than hiding them", () => {
    expect(summaryText({ ...s, unpriced_calls: 1 })).toBe("2 AI calls · $0.0123 + 1 unpriced · 41% of time");
    expect(summaryText({ ...s, calls: 1, unpriced_calls: 1, cost_nusd: 0, ai_share: 0 })).toBe("1 AI call · price unknown");
    // A tiny share is not shown as none.
    expect(summaryText({ ...s, ai_share: 0.002 })).toBe("2 AI calls · $0.0123 · <1% of time");
  });
});

describe("costNote and tokenRows", () => {
  it("says where the price came from", () => {
    expect(costNote({ cost_source: "provider" })).toBe("as the gateway reported it");
    expect(costNote({ cost_source: "unpriced" })).toBe("this model’s price is unknown");
    expect(costText({ cost_nusd: null, cost_source: "unpriced" })).toBe("Unknown: no price for this model");
    expect(costText({ cost_nusd: 10_330_000, cost_source: "catalog" })).toBe("$0.0103 · list price");
    // Why a call is unpriced: the bucket without a rate, or no usage reported (P9 review).
    expect(costText({ cost_nusd: null, cost_source: "unpriced", unpriced_reason: "no_rate", missing_bucket: "output" })).toBe(
      "Unknown: no rate for output tokens",
    );
    expect(costText({ cost_nusd: null, cost_source: "unpriced", unpriced_reason: "no_rate", missing_bucket: "unit:image" })).toBe("Unknown: no rate per image");
    expect(costText({ cost_nusd: null, cost_source: "unpriced", unpriced_reason: "no_usage" })).toBe("Unknown: the provider reported no usage");
    // Review round 2: a tier without a price sheet, and a failed call that used nothing.
    expect(costText({ cost_nusd: null, cost_source: "unpriced", unpriced_reason: "no_rate", missing_bucket: "tier:above_200k/batch" })).toBe(
      "Unknown: no price for the above 200k tier (batch)",
    );
    expect(costText({ cost_nusd: null, cost_source: "unpriced", unpriced_reason: "no_rate", missing_bucket: "tier:base/priority" })).toBe(
      "Unknown: no price for the priority service tier",
    );
    expect(costText({ cost_nusd: 0, cost_source: "failed" })).toBe("$0 · failed with no usage, nothing to pay");
    expect(costText({ cost_nusd: 10_330_000, cost_source: "override" })).toBe("$0.0103 · your project’s own price (AI pricing settings)");
    expect(costText({ cost_nusd: 10_330_000, cost_source: "override", cost_approximate: true })).toBe(
      "$0.0103 · your project’s own price, on the list price of the same model at its first-party provider",
    );
  });
  it("lists the buckets used", () => {
    expect(tokenRows(llmCall().usage)).toEqual([
      ["Input", 1000],
      ["Cache read", 2200],
      ["Output", 400],
      ["Reasoning", 10],
    ]);
  });
});

describe("spendCell", () => {
  const total = { calls: 10, cost_nusd: 4_000_000_000, unpriced_calls: 1, input_tokens: 0, output_tokens: 0 };
  const spend = (over: Partial<typeof total>) => ({ ...total, calls: 4, cost_nusd: 1_520_000_000, unpriced_calls: 0, input_tokens: 32_000, output_tokens: 4_100, ...over });
  it("is the cost in cents and its share of every consumer's", () => {
    expect(spendCell(spend({}), total)).toEqual({ text: "$1.52", share: "38%", unpriced: "", title: "4 AI calls, 32k tokens in, 4.1k out" });
    expect(spendCell(spend({ cost_nusd: 1_234_567_000_000 }), { ...total, cost_nusd: 2_000_000_000_000 }).text).toBe("$1,234.57");
  });
  it("shows unpriced calls beside the cost, and a tiny share", () => {
    expect(spendCell(spend({ calls: 2, cost_nusd: 100, unpriced_calls: 1, input_tokens: 5, output_tokens: 1 }), total)).toEqual({
      text: "<$0.01",
      share: "<1%",
      unpriced: "+1 unpriced",
      title: "2 AI calls, 5 tokens in, 1 out; 1 unpriced, not in the cost",
    });
  });
  it("reads unpriced, with no share, when no call had a price", () => {
    const all = spendCell(spend({ calls: 1, cost_nusd: 0, unpriced_calls: 1 }), total);
    expect([all.text, all.share, all.unpriced, all.title.startsWith("1 AI call,")]).toEqual(["unpriced", "", "", true]);
  });
  it("has no share without a priced total, and never over 100%", () => {
    expect(spendCell(spend({}), undefined).share).toBe("");
    expect(spendCell(spend({}), { ...total, cost_nusd: 0 }).share).toBe("");
    // The total read a moment before a new call landed.
    expect(spendCell(spend({ cost_nusd: 4_100_000_000 }), total).share).toBe("100%");
  });
  it("is a dash with no calls", () => {
    expect(spendCell(undefined, total)).toEqual({ text: "—", share: "", unpriced: "", title: "No AI calls in this range" });
    expect(spendCell(spend({ calls: 0 }), total).text).toBe("—");
  });
});
