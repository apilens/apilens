// node --test examples/ai-demo/feed.test.mjs (no network: only the batch builder runs)
import assert from "node:assert/strict";
import { test } from "node:test";
import { UNPRICED, buildBatches, v1Base } from "./feed.mjs";

const now = new Date("2026-12-02T12:00:00Z");

test("the same seed and now give the same batches", () => {
  assert.deepEqual(buildBatches({ seed: 3, now }), buildBatches({ seed: 3, now }));
  assert.notDeepEqual(buildBatches({ seed: 3, now }), buildBatches({ seed: 4, now }));
});

test("the default environment is demo, never production", () => {
  const { requests, llm_calls } = buildBatches({ now });
  for (const r of [...requests, ...llm_calls]) assert.equal(r.environment, "demo");
});

test("every call belongs to a request of the batch, inside its time, or to a job", () => {
  const { requests, llm_calls } = buildBatches({ now });
  const byTrace = new Map(requests.map((r) => [r.trace_id, r]));
  for (const c of llm_calls) {
    assert.match(c.trace_id, /^[0-9a-f]{32}$/);
    assert.match(c.span_id, /^[0-9a-f]{16}$/);
    const at = Date.parse(c.timestamp);
    assert.ok(now - at < 7 * 24 * 3600_000 && at < now.getTime(), "within the 7 days the edge accepts");
    if (c.attribution === "job") {
      assert.equal(c.job_name, "nightly_digest");
      continue;
    }
    const r = byTrace.get(c.trace_id);
    assert.ok(r, "its request is sent too");
    assert.equal(c.method, r.method);
    assert.equal(c.path, r.path);
    assert.equal(c.consumer_id, r.consumer_id);
    const start = Date.parse(r.timestamp);
    assert.ok(at >= start && at + c.duration_ms <= start + r.response_time_ms, `${c.path} call inside its request`);
  }
});

test("the scenarios are all there", () => {
  const { llm_calls } = buildBatches({ now });
  const models = new Set(llm_calls.map((c) => `${c.provider}/${c.request_model}`));
  for (const m of ["openai/gpt-4o", "openai/gpt-4o-mini", "anthropic/claude-sonnet-4-5", "gemini/gemini-2.5-flash", "openai/text-embedding-3-small"]) {
    assert.ok(models.has(m), m);
  }
  assert.ok(llm_calls.some((c) => c.provider === "bedrock"), "a Bedrock call");
  assert.ok(llm_calls.some((c) => c.operation === "embeddings"), "an embedding");
  assert.ok(llm_calls.some((c) => c.usage.cache_read > 0 && c.provider === "anthropic"), "cache reads");
  assert.ok(llm_calls.some((c) => c.usage.cache_write_5m > 0), "cache writes");
  assert.ok(llm_calls.some((c) => c.streaming && c.ttft_ms > 0), "a stream with TTFT");
  assert.ok(llm_calls.some((c) => c.usage_estimated), "an estimated call");
  assert.ok(llm_calls.some((c) => c.provider_cost_usd > 0 && c.provider === "openrouter"), "a gateway cost");
  assert.ok(llm_calls.some((c) => c.provider === UNPRICED.provider && c.request_model === UNPRICED.model), "the unpriced model");

  const failed = llm_calls.find((c) => c.status === "error");
  assert.equal(failed.error_type, "rate_limit_error");
  assert.ok(llm_calls.some((c) => c.trace_id === failed.trace_id && c.attempt === 2 && c.status === "ok"), "the retry succeeded");

  const loop = llm_calls.filter((c) => c.agent_name === "research-agent");
  assert.equal(loop.length, 12);
  assert.equal(new Set(loop.map((c) => c.trace_id)).size, 1, "one request");
  assert.equal(new Set(loop.map((c) => c.conversation_id)).size, 1, "one conversation");
  assert.ok(loop.filter((c) => c.tool_calls.length > 0).length >= 10, "tool calls");
  for (let i = 1; i < loop.length; i++) assert.ok(loop[i].usage.input > loop[i - 1].usage.input, "the context grows");
});

test("v1Base takes the edge URL with or without /v1", () => {
  assert.equal(v1Base("http://localhost:8080"), "http://localhost:8080/v1");
  assert.equal(v1Base("http://apilens:8080/v1/"), "http://apilens:8080/v1");
  assert.equal(v1Base(""), "http://localhost:8080/v1");
});
