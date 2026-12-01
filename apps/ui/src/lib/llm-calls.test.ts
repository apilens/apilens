import { describe, expect, it } from "vitest";
import type { LlmCall, LlmCallsSummary } from "./identity";
import { chipText, costNote, formatCost, formatTokens, summaryText, tokenRows } from "./llm-calls";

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
    expect(formatTokens(Number.NaN)).toBe("0");
  });
});

describe("chipText", () => {
  it("is in→out tokens · cost, with every input and output bucket counted", () => {
    expect(chipText(llmCall())).toBe("3.2k→410 · $0.0111");
  });
  it("reads a call that failed before using tokens by its error", () => {
    expect(chipText(llmCall({ status: "error", error_type: "rate_limit_error", usage: { ...usage }, cost_nusd: null }))).toBe("rate_limit_error");
  });
  it("marks estimated tokens and unknown prices", () => {
    expect(chipText(llmCall({ usage_estimated: true, cost_nusd: null }))).toBe("~3.2k→~410 · —");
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
  });
});

describe("costNote and tokenRows", () => {
  it("says where the price came from", () => {
    expect(costNote({ cost_source: "provider" })).toBe("as the gateway reported it");
    expect(costNote({ cost_source: "unpriced" })).toBe("this model’s price is unknown");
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
