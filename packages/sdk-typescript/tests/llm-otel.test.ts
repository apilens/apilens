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
    // The AI SDK's anthropic inputTokens already excludes cache reads.
    expect(calls[0].usage).toMatchObject({
      input: 900,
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
      // A second span of the same model 20 ms later has no unpaired twin
      // left (twins pair one to one), so it is a call of its own.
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
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.capture_layer)).toEqual(["http", "otel"]);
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

  // Review item 7: the cross-layer dedupe outlives the request stamp, works
  // outside a request and in both orders, and never merges OTel with OTel.
  function clientCall(
    trace: string,
    responseId: string,
    model: string,
    startMs = 1_764_000_000_000,
  ): ApiLensLlmCallRecord {
    return {
      timestamp: new Date(startMs).toISOString(),
      environment: "",
      project_slug: "",
      app_id: "",
      trace_id: trace,
      span_id: "",
      response_id: responseId,
      attribution: "",
      method: "",
      path: "",
      consumer_id: "",
      consumer_name: "",
      consumer_group: "",
      job_name: "",
      provider: "anthropic",
      request_model: model,
      response_model: model,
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
      streaming: true,
      usage_estimated: false,
      after_response: false,
      duration_ms: 900,
      ttft_ms: null,
      agent_name: "",
      conversation_id: "",
      tool_calls: [],
      capture_layer: "client",
      sdk: "",
      release: "",
      commit: "",
    };
  }

  function tracedSpan(
    trace: string,
    spanId: string,
    attributes: GenAiReadableSpan["attributes"],
    startTime: [number, number] = START,
  ): GenAiReadableSpan {
    return span(spanId, attributes, { startTime, spanContext: () => ({ traceId: trace, spanId }) });
  }

  const doStream = (responseId: string): GenAiReadableSpan["attributes"] => ({
    "ai.operationId": "ai.streamText.doStream",
    "ai.model.provider": "anthropic.messages",
    "ai.model.id": "claude-sonnet-4-5",
    ...(responseId ? { "ai.response.id": responseId } : {}),
    "ai.usage.inputTokens": 10,
    "ai.usage.outputTokens": 5,
  });

  it("dedupes a streamText span that ends after the response was stamped", () => {
    const trace = "a0000000000000000000000000000001";
    const scope = beginRequestScope(trace, currentRecorder());
    runWithScope(scope, () =>
      dispatch(clientCall(trace, "msg-late", "claude-sonnet-4-5"), captureOrigin()),
    );
    stamp(scope);
    // The stream is read to its end after the handler returned: its span ends now.
    runWithScope(scope, () => {
      processor.onEnd(tracedSpan(trace, "00f067aa0ba90301", doStream("msg-late")));
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].capture_layer).toBe("client");
  });

  it("dedupes a no-id span 10 ms from its client call after the stamp", () => {
    const trace = "a0000000000000000000000000000009";
    const scope = beginRequestScope(trace, currentRecorder());
    runWithScope(scope, () =>
      dispatch(clientCall(trace, "", "claude-sonnet-4-5"), captureOrigin()),
    );
    stamp(scope);
    runWithScope(scope, () =>
      processor.onEnd(
        tracedSpan(trace, "00f067aa0ba90302", doStream(""), [1_764_000_000, 10_000_000]),
      ),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].capture_layer).toBe("client");
  });

  it("dedupes when the span ends before the client records the call", () => {
    const trace = "a0000000000000000000000000000002";
    const scope = beginRequestScope(trace, currentRecorder());
    runWithScope(scope, () => {
      processor.onEnd(tracedSpan(trace, "00f067aa0ba90303", doStream("msg-first")));
      dispatch(clientCall(trace, "msg-first", "claude-sonnet-4-5"), captureOrigin());
    });
    stamp(scope);
    expect(calls).toHaveLength(1);
    // The client's own record (provider usage, in-process timing) is the one kept.
    expect(calls[0].capture_layer).toBe("client");
  });

  it("dedupes outside any request, in both orders", () => {
    const trace = "a0000000000000000000000000000003";
    dispatch(clientCall(trace, "msg-out", "claude-sonnet-4-5"), captureOrigin());
    processor.onEnd(tracedSpan(trace, "00f067aa0ba90304", doStream("msg-out")));
    const trace2 = "a0000000000000000000000000000004";
    processor.onEnd(tracedSpan(trace2, "00f067aa0ba90305", doStream("")));
    dispatch(clientCall(trace2, "", "claude-sonnet-4-5"), captureOrigin());
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.attribution)).toEqual(["none", "none"]);
  });

  // embedMany-style fan-out: N parallel calls of one model, no response ids, all within 50 ms.
  const embedSpan = (trace: string, i: number): GenAiReadableSpan =>
    tracedSpan(
      trace,
      `00f067aa0ba9040${i}`,
      {
        "ai.operationId": "ai.embedMany.doEmbed",
        "ai.model.provider": "openai.embedding",
        "ai.model.id": "text-embedding-3-small",
        "ai.usage.tokens": 8,
      },
      [1_764_000_000, i * 5_000_000],
    );
  const embedCall = (trace: string, i: number): ApiLensLlmCallRecord => ({
    ...clientCall(trace, "", "text-embedding-3-small", 1_764_000_000_000 + i * 5),
    provider: "openai",
    operation: "embeddings",
  });

  it("pairs N parallel client calls with their N OTel twins one to one", () => {
    const trace = "a0000000000000000000000000000006";
    const scope = beginRequestScope(trace, currentRecorder());
    runWithScope(scope, () => {
      for (let i = 0; i < 4; i++) {
        dispatch(embedCall(trace, i), captureOrigin());
      }
      for (let i = 0; i < 4; i++) {
        processor.onEnd(embedSpan(trace, i));
      }
    });
    stamp(scope);
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.capture_layer === "client")).toBe(true);
  });

  it("pairs them one to one when the OTel spans end first", () => {
    const trace = "a0000000000000000000000000000008";
    const scope = beginRequestScope(trace, currentRecorder());
    runWithScope(scope, () => {
      for (let i = 0; i < 4; i++) {
        processor.onEnd(embedSpan(trace, i));
      }
      for (let i = 0; i < 4; i++) {
        dispatch(embedCall(trace, i), captureOrigin());
      }
    });
    stamp(scope);
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.capture_layer === "client")).toBe(true);
  });

  it("never drops a client call whose OTel twin is missing (N client, N-1 OTel)", () => {
    const trace = "a0000000000000000000000000000007";
    const scope = beginRequestScope(trace, currentRecorder());
    runWithScope(scope, () => {
      for (let i = 0; i < 3; i++) {
        processor.onEnd(embedSpan(trace, i));
      }
      for (let i = 0; i < 4; i++) {
        dispatch(embedCall(trace, i), captureOrigin());
      }
    });
    stamp(scope);
    expect(calls).toHaveLength(4);
  });

  it("keeps parallel OTel calls of one model apart (no OTel-to-OTel fallback)", () => {
    const trace = "a0000000000000000000000000000005";
    const scope = beginRequestScope(trace, currentRecorder());
    runWithScope(scope, () => {
      for (let i = 0; i < 3; i++) {
        processor.onEnd(
          tracedSpan(
            trace,
            `00f067aa0ba9031${i}`,
            {
              "ai.operationId": "ai.embed.doEmbed",
              "ai.model.provider": "openai.embedding",
              "ai.model.id": "text-embedding-3-small",
              "ai.usage.tokens": 8,
            },
            [1_764_000_000, i * 5_000_000],
          ),
        );
      }
    });
    stamp(scope);
    expect(calls).toHaveLength(3);
  });

  it("does not take thoughts out of Gemini legacy completion tokens (candidates only)", () => {
    processor.onEnd(
      span("00f067aa0ba90320", {
        "llm.request.type": "chat",
        "gen_ai.system": "gcp.gemini",
        "gen_ai.request.model": "gemini-2.5-pro",
        "gen_ai.usage.prompt_tokens": 800,
        "gen_ai.usage.completion_tokens": 500,
        "gen_ai.usage.reasoning_tokens": 700,
      }),
    );
    expect(calls[0].usage).toMatchObject({ input: 800, output: 500, reasoning: 700 });
  });

  it("takes reasoning out of Gemini semconv output (semconv totals include it)", () => {
    processor.onEnd(
      span("00f067aa0ba90323", {
        "gen_ai.operation.name": "generate_content",
        "gen_ai.provider.name": "gcp.gemini",
        "gen_ai.request.model": "gemini-2.5-pro",
        "gen_ai.usage.input_tokens": 800,
        "gen_ai.usage.output_tokens": 1200,
        "gen_ai.usage.reasoning.output_tokens": 700,
      }),
    );
    expect(calls[0].usage).toMatchObject({ input: 800, output: 500, reasoning: 700 });
  });

  it("applies the AI SDK google provider rules: cache in input, thoughts not in output", () => {
    processor.onEnd(
      span("00f067aa0ba90324", {
        "ai.operationId": "ai.generateText.doGenerate",
        "ai.model.provider": "google.generative-ai",
        "ai.model.id": "gemini-2.5-flash",
        "gen_ai.system": "google.generative-ai",
        "ai.usage.inputTokens": 1500,
        "ai.usage.cachedInputTokens": 1000,
        "ai.usage.outputTokens": 200,
        "ai.usage.reasoningTokens": 300,
      }),
    );
    expect(calls[0]).toMatchObject({ provider: "gemini" });
    expect(calls[0].usage).toMatchObject({
      input: 500,
      cache_read: 1000,
      output: 200,
      reasoning: 300,
    });
  });

  it("does not take cache out of Anthropic input on Vercel spans (inputTokens excludes it)", () => {
    processor.onEnd(
      span("00f067aa0ba90321", {
        "ai.operationId": "ai.generateText.doGenerate",
        "ai.model.provider": "anthropic.messages",
        "ai.model.id": "claude-sonnet-4-5",
        "ai.usage.inputTokens": 300,
        "ai.usage.cachedInputTokens": 2000,
        "ai.usage.outputTokens": 40,
      }),
    );
    expect(calls[0].usage).toMatchObject({ input: 300, cache_read: 2000, output: 40 });
  });

  it("reads Vercel embedding usage from ai.usage.tokens", () => {
    processor.onEnd(
      span("00f067aa0ba90322", {
        "ai.operationId": "ai.embedMany.doEmbed",
        "ai.model.provider": "openai.embedding",
        "ai.model.id": "text-embedding-3-large",
        "ai.usage.tokens": 64,
      }),
    );
    expect(calls[0]).toMatchObject({ operation: "embeddings" });
    expect(calls[0].usage.input).toBe(64);
  });
});
