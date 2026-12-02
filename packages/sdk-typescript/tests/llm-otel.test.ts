/**
 * The OpenTelemetry GenAI bridge (P7.5): framework generation spans become
 * LLM call records attributed in-process. Spans are fake ReadableSpan-shaped
 * objects; nothing talks to a provider.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiLensGenAiSpanProcessor, type GenAiReadableSpan } from "../src/index.js";
import {
  beginRequestScope,
  captureOrigin,
  currentRecorder,
  dispatch,
  runWithScope,
  stampRequest,
} from "../src/llm/context.js";
import type { ApiLensLlmCallRecord } from "../src/types.js";
import { resetLlm, useStub } from "./llm-helpers.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const START: [number, number] = [1_764_000_000, 0];

function span(
  spanId: string,
  attributes: GenAiReadableSpan["attributes"],
  extra: Partial<GenAiReadableSpan> = {},
): GenAiReadableSpan {
  return {
    name: "span",
    attributes,
    startTime: START,
    duration: [1, 250_000_000],
    status: { code: 0 },
    spanContext: () => ({ traceId: TRACE, spanId }),
    ...extra,
  };
}

function inRequest(fn: () => void): ReturnType<typeof beginRequestScope> {
  const scope = beginRequestScope(TRACE, currentRecorder());
  runWithScope(scope, fn);
  return scope;
}

function stamp(scope: ReturnType<typeof beginRequestScope>): void {
  if (!scope.request) {
    throw new Error("no request scope");
  }
  stampRequest(scope.request, {
    method: "post",
    path: "/summarize",
    appId: "svc",
    environment: "test",
    consumerId: "acme",
    consumerName: "Acme",
    consumerGroup: "",
  });
}

describe("ApiLensGenAiSpanProcessor", () => {
  let calls: ApiLensLlmCallRecord[];
  let processor: ApiLensGenAiSpanProcessor;

  beforeEach(() => {
    calls = useStub();
    processor = new ApiLensGenAiSpanProcessor();
  });
  afterEach(() => resetLlm());

  it("attributes a gen_ai chat span to the request it ran in", () => {
    const scope = inRequest(() =>
      processor.onEnd(
        span("00f067aa0ba902b7", {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": "openai",
          "gen_ai.request.model": "gpt-4o",
          "gen_ai.response.model": "gpt-4o-2024-08-06",
          "gen_ai.response.id": "chatcmpl-1",
          "gen_ai.response.finish_reasons": ["stop"],
          "gen_ai.usage.input_tokens": 1200,
          "gen_ai.usage.cache_read.input_tokens": 200,
          "gen_ai.usage.output_tokens": 300,
        }),
      ),
    );
    expect(calls).toHaveLength(0); // held until the request is recorded
    stamp(scope);
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c).toMatchObject({
      attribution: "request",
      method: "POST",
      path: "/summarize",
      consumer_id: "acme",
      provider: "openai",
      request_model: "gpt-4o",
      response_model: "gpt-4o-2024-08-06",
      response_id: "chatcmpl-1",
      finish_reason: "stop",
      operation: "chat",
      capture_layer: "otel",
      trace_id: TRACE,
      span_id: "00f067aa0ba902b7",
      duration_ms: 1250,
    });
    expect(c.usage).toMatchObject({ input: 1000, cache_read: 200, output: 300 });
  });

  it("maps Vercel ai.generateText.doGenerate with non-overlapping buckets", () => {
    const scope = inRequest(() =>
      processor.onEnd(
        span("00f067aa0ba902b8", {
          "ai.operationId": "ai.generateText.doGenerate",
          "ai.model.provider": "anthropic.messages",
          "ai.model.id": "claude-sonnet-4-5",
          "ai.response.model": "claude-sonnet-4-5-20250929",
          "ai.response.id": "msg_01",
          "ai.response.finishReason": "tool-calls",
          "ai.response.toolCalls": JSON.stringify([{ toolName: "weather", toolCallId: "t1" }]),
          "ai.usage.inputTokens": 900,
          "ai.usage.cachedInputTokens": 400,
          "ai.usage.outputTokens": 500,
          "ai.usage.reasoningTokens": 120,
        }),
      ),
    );
    stamp(scope);
    expect(calls[0]).toMatchObject({
      provider: "anthropic",
      request_model: "claude-sonnet-4-5",
      response_model: "claude-sonnet-4-5-20250929",
      response_id: "msg_01",
      finish_reason: "tool-calls",
      tool_calls: ["weather"],
      streaming: false,
    });
    expect(calls[0].usage).toMatchObject({
      input: 500,
      cache_read: 400,
      output: 380,
      reasoning: 120,
    });
  });

  it("maps an OpenInference LLM span", () => {
    const scope = inRequest(() =>
      processor.onEnd(
        span("00f067aa0ba902b9", {
          "openinference.span.kind": "LLM",
          "llm.provider": "openai",
          "llm.system": "openai",
          "llm.model_name": "gpt-4o-mini",
          "llm.token_count.prompt": 50,
          "llm.token_count.completion": 20,
          "llm.token_count.total": 70,
          "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "search",
          "session.id": "conv-9",
        }),
      ),
    );
    stamp(scope);
    expect(calls[0]).toMatchObject({
      provider: "openai",
      request_model: "gpt-4o-mini",
      operation: "chat",
      tool_calls: ["search"],
      conversation_id: "conv-9",
    });
    expect(calls[0].usage).toMatchObject({ input: 50, output: 20 });
  });

  it("counts only leaf generations and names their agent", () => {
    const agent = span(
      "a000000000000001",
      {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "researcher",
        // Rolled-up usage of the whole run: structure, never a call.
        "gen_ai.usage.input_tokens": 5000,
        "gen_ai.usage.output_tokens": 900,
      },
      { name: "invoke_agent researcher" },
    );
    const tool = span(
      "a000000000000003",
      {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "search",
        "gen_ai.usage.input_tokens": 10,
      },
      { parentSpanContext: { spanId: "a000000000000001" } },
    );
    const child = span(
      "a000000000000002",
      {
        "gen_ai.operation.name": "chat",
        "gen_ai.system": "openai",
        "gen_ai.request.model": "gpt-4o",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 10,
      },
      { parentSpanId: "a000000000000001" },
    );
    const scope = inRequest(() => {
      processor.onStart(agent);
      processor.onEnd(tool);
      processor.onEnd(child);
      processor.onEnd(agent);
    });
    stamp(scope);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agent_name: "researcher", request_model: "gpt-4o" });
    expect(calls[0].usage).toMatchObject({ input: 100, output: 10 });
  });

  it("skips a call the fetch hook already captured", () => {
    const scope = inRequest(() => {
      // What the fetch hook (L1) recorded for the call.
      dispatch(
        {
          timestamp: new Date(1_764_000_000_000).toISOString(),
          environment: "",
          project_slug: "",
          app_id: "",
          trace_id: TRACE,
          span_id: "",
          response_id: "chatcmpl-dup",
          attribution: "",
          method: "",
          path: "",
          consumer_id: "",
          consumer_name: "",
          consumer_group: "",
          job_name: "",
          provider: "openai",
          request_model: "gpt-4o",
          response_model: "gpt-4o",
          operation: "chat",
          service_tier: "",
          usage: {
            input: 10,
            cache_read: 0,
            cache_write_5m: 0,
            cache_write_1h: 0,
            output: 5,
            reasoning: 0,
            audio_in: 0,
            audio_out: 0,
            image_in: 0,
          },
          units: 0,
          unit_kind: "",
          provider_cost_usd: null,
          status: "ok",
          error_type: "",
          finish_reason: "stop",
          attempt: 1,
          streaming: false,
          usage_estimated: false,
          after_response: false,
          duration_ms: 900,
          ttft_ms: null,
          agent_name: "",
          conversation_id: "",
          tool_calls: [],
          capture_layer: "http",
          sdk: "",
          release: "",
          commit: "",
        },
        captureOrigin(),
      );
      processor.onEnd(
        span("00f067aa0ba902ba", {
          "openinference.span.kind": "LLM",
          "llm.model_name": "gpt-4o",
          "gen_ai.response.id": "chatcmpl-dup",
          "llm.token_count.prompt": 10,
          "llm.token_count.completion": 5,
        }),
      );
      // Same model, no response id, started 20 ms apart: the same call too.
      processor.onEnd(
        span(
          "00f067aa0ba902bb",
          {
            "openinference.span.kind": "LLM",
            "llm.model_name": "gpt-4o",
            "llm.token_count.prompt": 10,
          },
          { startTime: [1_764_000_000, 20_000_000] },
        ),
      );
    });
    stamp(scope);
    expect(calls).toHaveLength(1);
    expect(calls[0].capture_layer).toBe("http");
  });

  it("sends calls outside a request unattributed", () => {
    processor.onEnd(
      span("00f067aa0ba902bc", {
        "llm.request.type": "chat",
        "gen_ai.system": "Anthropic",
        "gen_ai.request.model": "claude-haiku-4-5",
        "gen_ai.usage.prompt_tokens": 40,
        "gen_ai.usage.completion_tokens": 8,
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ attribution: "none", provider: "anthropic", app_id: "svc" });
  });

  it("ignores structure and plain spans", () => {
    processor.onEnd(
      span("1", { "openinference.span.kind": "CHAIN", "llm.token_count.prompt": 99 }),
    );
    processor.onEnd(span("2", { "ai.operationId": "ai.generateText", "ai.usage.inputTokens": 99 }));
    processor.onEnd(span("3", { "http.request.method": "GET" }));
    expect(calls).toHaveLength(0);
  });

  it("never throws out of onStart or onEnd", () => {
    const hostile = {
      get attributes(): never {
        throw new Error("boom");
      },
      spanContext: () => {
        throw new Error("boom");
      },
    } as unknown as GenAiReadableSpan;
    expect(() => processor.onStart(hostile)).not.toThrow();
    expect(() => processor.onEnd(hostile)).not.toThrow();
    expect(() => processor.onEnd(undefined as unknown as GenAiReadableSpan)).not.toThrow();
    expect(calls).toHaveLength(0);
  });
});
