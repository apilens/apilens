package ai.apilens.llm;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensConsumer;
import ai.apilens.TraceContext;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import ai.apilens.llm.otel.ApiLensGenAiSpanProcessor;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.context.Scope;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** The OTel bridge: framework GenAI spans become LLM calls of their request (plan P7.5). */
class GenAiSpanProcessorTest {
  private RecordingClient client;
  private SdkTracerProvider provider;
  private Tracer tracer;

  @BeforeEach
  void setUp() {
    client = new RecordingClient(Map.of());
    ApiLensLlm.instrument(client);
    LlmContext.clearRecent();
    provider = SdkTracerProvider.builder().addSpanProcessor(new ApiLensGenAiSpanProcessor()).build();
    tracer = provider.get("test");
  }

  @AfterEach
  void tearDown() {
    provider.close();
    ApiLensLlm.uninstrument();
    LlmContext.clearRecent();
  }

  /** A Spring AI chat model observation, as its Micrometer-OTel bridge exports it. */
  private void springAiChat(String responseId) {
    Span span = tracer.spanBuilder("chat gpt-4o-mini")
        .setAttribute("gen_ai.operation.name", "chat")
        .setAttribute("gen_ai.system", "openai")
        .setAttribute("gen_ai.request.model", "gpt-4o-mini")
        .startSpan();
    span.setAttribute("gen_ai.response.model", "gpt-4o-mini-2024-07-18");
    span.setAttribute("gen_ai.response.id", responseId);
    span.setAttribute(AttributeKey.stringArrayKey("gen_ai.response.finish_reasons"), List.of("STOP"));
    span.setAttribute("gen_ai.usage.input_tokens", 120L);
    span.setAttribute("gen_ai.usage.output_tokens", 30L);
    span.setAttribute("gen_ai.usage.total_tokens", 150L);
    span.end();
  }

  @Test
  void aSpringAiChatSpanInARequestGetsTheRequestAttribution() {
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      springAiChat("chatcmpl-spring-1");
    }
    assertTrue(client.wires().isEmpty(), "held until the request is captured");
    LlmContext.stampRequest(client, trace, "POST", "/summarize", "orders-api", "staging", ApiLensConsumer.of("acme"));
    Map<String, Object> wire = client.only();
    assertEquals("request", wire.get("attribution"));
    assertEquals("POST", wire.get("method"));
    assertEquals("/summarize", wire.get("path"));
    assertEquals("acme", wire.get("consumer_id"));
    assertEquals("otel", wire.get("capture_layer"));
    assertEquals("openai", wire.get("provider"));
    assertEquals("chat", wire.get("operation"));
    assertEquals("gpt-4o-mini", wire.get("request_model"));
    assertEquals("gpt-4o-mini-2024-07-18", wire.get("response_model"));
    assertEquals("chatcmpl-spring-1", wire.get("response_id"));
    assertEquals("stop", wire.get("finish_reason"));
    @SuppressWarnings("unchecked")
    Map<String, Object> usage = (Map<String, Object>) wire.get("usage");
    assertEquals(120L, usage.get("input"));
    assertEquals(30L, usage.get("output"));
    assertTrue(((String) wire.get("trace_id")).matches("[0-9a-f]{32}"));
    assertTrue(((String) wire.get("span_id")).matches("[0-9a-f]{16}"));
  }

  @Test
  void aLangChain4jSpanMapsWithCacheAndReasoningInTheirOwnBuckets() {
    Span service = tracer.spanBuilder("langchain4j.aiservices.Assistant.chat").startSpan();
    try (Scope ignored = service.makeCurrent()) {
      Span span = tracer.spanBuilder("chat claude-sonnet-4-5")
          .setAttribute("gen_ai.operation.name", "chat")
          .setAttribute("gen_ai.provider.name", "anthropic")
          .setAttribute("gen_ai.request.model", "claude-sonnet-4-5")
          .startSpan();
      span.setAttribute("gen_ai.response.id", "msg_lc4j_1");
      span.setAttribute("gen_ai.usage.input_tokens", 1000L);
      span.setAttribute("gen_ai.usage.cache_read.input_tokens", 600L);
      span.setAttribute("gen_ai.usage.cache_creation.input_tokens", 100L);
      span.setAttribute("gen_ai.usage.output_tokens", 250L);
      span.setAttribute("gen_ai.usage.reasoning.output_tokens", 50L);
      span.setStatus(StatusCode.ERROR);
      span.setAttribute("error.type", "overloaded_error");
      span.end();
    }
    service.end();
    Map<String, Object> wire = client.only();
    assertEquals("none", wire.get("attribution"));
    assertEquals("anthropic", wire.get("provider"));
    assertEquals("error", wire.get("status"));
    assertEquals("overloaded_error", wire.get("error_type"));
    @SuppressWarnings("unchecked")
    Map<String, Object> usage = (Map<String, Object>) wire.get("usage");
    assertEquals(300L, usage.get("input"));
    assertEquals(600L, usage.get("cache_read"));
    assertEquals(100L, usage.get("cache_write_5m"));
    assertEquals(200L, usage.get("output"));
    assertEquals(50L, usage.get("reasoning"));
  }

  @Test
  void anAgentSpanWithRolledUpUsageIsNotACallButNamesItsGenerations() {
    Span agent = tracer.spanBuilder("invoke_agent researcher")
        .setAttribute("gen_ai.operation.name", "invoke_agent")
        .setAttribute("gen_ai.agent.name", "researcher")
        .startSpan();
    try (Scope a = agent.makeCurrent()) {
      Span chain = tracer.spanBuilder("plan").setAttribute("openinference.span.kind", "CHAIN").startSpan();
      try (Scope c = chain.makeCurrent()) {
        for (int i = 0; i < 2; i++) {
          tracer.spanBuilder("chat gpt-4o")
              .setAttribute("gen_ai.operation.name", "chat")
              .setAttribute("gen_ai.system", "openai")
              .setAttribute("gen_ai.request.model", "gpt-4o")
              .setAttribute("gen_ai.response.id", "chatcmpl-agent-" + i)
              .setAttribute("gen_ai.usage.input_tokens", 100L)
              .setAttribute("gen_ai.usage.output_tokens", 10L)
              .startSpan().end();
        }
        tracer.spanBuilder("execute_tool search")
            .setAttribute("gen_ai.operation.name", "execute_tool")
            .setAttribute("gen_ai.tool.name", "search")
            .startSpan().end();
      }
      chain.end();
    }
    // LangGraph-style roll-up of its children's usage on the agent span.
    agent.setAttribute("gen_ai.usage.input_tokens", 200L);
    agent.setAttribute("gen_ai.usage.output_tokens", 20L);
    agent.end();
    List<Map<String, Object>> wires = client.wires();
    assertEquals(2, wires.size(), "only the two generations are calls: " + wires);
    for (Map<String, Object> wire : wires) {
      assertEquals("researcher", wire.get("agent_name"));
    }
  }

  @Test
  void aCallTheHttpLayerAlreadyCapturedIsNotRecordedTwice() {
    LlmProviders.Target target = LlmProviders.match("api.openai.com", "/v1/chat/completions", null);
    LlmCall call = LlmHttp.begin(target, name -> null,
        "{\"model\":\"gpt-4o-mini\"}".getBytes(StandardCharsets.UTF_8), null, "", "");
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    byte[] body = ("{\"id\":\"chatcmpl-dup-1\",\"model\":\"gpt-4o-mini\",\"choices\":[{\"finish_reason\":\"stop\"}],"
        + "\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":30}}").getBytes(StandardCharsets.UTF_8);
    call.feed(body, 0, body.length);
    call.complete();
    assertEquals(1, client.wires().size());
    springAiChat("chatcmpl-dup-1");
    assertEquals(1, client.wires().size(), "the framework span of the same call is skipped");
    assertEquals("http", client.only().get("capture_layer"));
    // A different call is still recorded.
    springAiChat("chatcmpl-other");
    assertEquals(2, client.wires().size());
  }

  @Test
  void openInferenceAndVercelSpansMapToo() {
    tracer.spanBuilder("ChatOpenAI")
        .setAttribute("openinference.span.kind", "LLM")
        .setAttribute("llm.provider", "openai")
        .setAttribute("llm.model_name", "gpt-4.1")
        .setAttribute("llm.token_count.prompt", 500L)
        .setAttribute("llm.token_count.prompt_details.cache_read", 200L)
        .setAttribute("llm.token_count.completion", 40L)
        .setAttribute("llm.output_messages.0.message.tool_calls.0.tool_call.function.name", "get_weather")
        .startSpan().end();
    tracer.spanBuilder("ai.streamText.doStream")
        .setAttribute("ai.operationId", "ai.streamText.doStream")
        .setAttribute("ai.model.provider", "google.generative-ai")
        .setAttribute("ai.model.id", "gemini-2.5-flash")
        .setAttribute("ai.usage.inputTokens", 80L)
        .setAttribute("ai.usage.outputTokens", 20L)
        .setAttribute("ai.response.msToFirstChunk", 312.5)
        .startSpan().end();
    List<Map<String, Object>> wires = client.wires();
    assertEquals(2, wires.size());
    Map<String, Object> oi = wires.get(0);
    assertEquals("gpt-4.1", oi.get("request_model"));
    assertEquals(List.of("get_weather"), oi.get("tool_calls"));
    @SuppressWarnings("unchecked")
    Map<String, Object> usage = (Map<String, Object>) oi.get("usage");
    assertEquals(300L, usage.get("input"));
    assertEquals(200L, usage.get("cache_read"));
    Map<String, Object> vercel = wires.get(1);
    assertEquals("gemini", vercel.get("provider"));
    assertEquals(true, vercel.get("streaming"));
    assertEquals(312.5, vercel.get("ttft_ms"));
  }

  @Test
  void spansThatAreNotGenerationsOrHaveGarbageAttributesNeverThrow() {
    assertDoesNotThrow(() -> {
      tracer.spanBuilder("GET /health").setAttribute("http.request.method", "GET").startSpan().end();
      tracer.spanBuilder("chat")
          .setAttribute("gen_ai.operation.name", "chat")
          .setAttribute("gen_ai.usage.input_tokens", "lots")
          .setAttribute("gen_ai.usage.output_tokens", -5L)
          .setAttribute(AttributeKey.stringArrayKey("gen_ai.response.finish_reasons"), List.of())
          .setAttribute(AttributeKey.longArrayKey("gen_ai.request.model"), List.of(1L, 2L))
          .startSpan().end();
    });
    // The non-HTTP span is ignored; the broken one is a call with no tokens rather than an error.
    Map<String, Object> wire = client.only();
    @SuppressWarnings("unchecked")
    Map<String, Object> usage = (Map<String, Object>) wire.get("usage");
    assertEquals(0L, usage.get("input"));
    assertEquals(0L, usage.get("output"));
  }

  @Test
  void nothingIsRecordedWhenCaptureIsOff() {
    ApiLensLlm.uninstrument();
    springAiChat("chatcmpl-off");
    assertTrue(client.wires().isEmpty());
  }
}
