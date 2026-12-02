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
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.sdk.trace.ReadableSpan;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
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

  private static LlmCallRecord httpCall(String traceId, String model, Instant start) {
    LlmCallRecord r = new LlmCallRecord();
    r.captureLayer = "http";
    r.provider = "openai";
    r.requestModel = model;
    r.timestamp = start;
    r.traceId = traceId;
    return r;
  }

  private static Map<String, Object> embedSpan(String model) {
    Map<String, Object> attrs = new HashMap<>();
    attrs.put("gen_ai.operation.name", "embeddings");
    attrs.put("gen_ai.system", "openai");
    attrs.put("gen_ai.request.model", model);
    attrs.put("gen_ai.usage.input_tokens", 8L);
    return attrs;
  }

  /**
   * Two requests at once, same model, same start millisecond, no response ids: request A's HTTP
   * call skips only A's framework twin. Request B made no HTTP call, so its framework call is
   * recorded (a JVM-wide memory of recent calls would wrongly drop it).
   */
  @Test
  void concurrentRequestsOnlyDedupeTheirOwnCalls() throws Exception {
    Instant start = Instant.parse("2026-12-02T10:00:00.123Z");
    TraceContext a = TraceContext.begin("");
    TraceContext b = TraceContext.begin("");
    LlmContext.beginRequest(a);
    LlmContext.beginRequest(b);
    CountDownLatch httpDone = new CountDownLatch(1);
    AtomicInteger recordedB = new AtomicInteger(-1);
    AtomicInteger recordedA = new AtomicInteger(-1);
    Thread ta = new Thread(() -> {
      try (TraceContext.Scope ignored = a.makeCurrent()) {
        LlmContext.dispatch(httpCall(a.traceId(), "text-embedding-3-small", start), null);
        httpDone.countDown();
        recordedA.set(GenAiCalls.record(embedSpan("text-embedding-3-small"), "embeddings", a.traceId(),
            "00000000000000a1", start, 5, false, "") ? 1 : 0);
      }
    });
    Thread tb = new Thread(() -> {
      try (TraceContext.Scope ignored = b.makeCurrent()) {
        httpDone.await(5, TimeUnit.SECONDS);
        recordedB.set(GenAiCalls.record(embedSpan("text-embedding-3-small"), "embeddings", b.traceId(),
            "00000000000000b1", start, 5, false, "") ? 1 : 0);
      } catch (InterruptedException ex) {
        Thread.currentThread().interrupt();
      }
    });
    ta.start();
    tb.start();
    ta.join(5000);
    tb.join(5000);
    assertEquals(0, recordedA.get(), "request A's framework twin of its HTTP call is skipped");
    assertEquals(1, recordedB.get(), "request B's own framework call is recorded");
  }

  /** A streamed call whose framework span ends after the response was sent is still a twin. */
  @Test
  void aTwinEndingAfterTheResponseIsStillSkipped() {
    Instant start = Instant.parse("2026-12-02T10:00:01Z");
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      LlmContext.dispatch(httpCall(trace.traceId(), "gpt-4o", start), null);
    }
    LlmContext.stampRequest(client, trace, "POST", "/chat", "orders-api", "staging", ApiLensConsumer.empty());
    Map<String, Object> attrs = embedSpan("gpt-4o");
    attrs.put("gen_ai.operation.name", "chat");
    assertTrue(!GenAiCalls.record(attrs, "chat gpt-4o", trace.traceId(), "00000000000000c1", start.plusMillis(3), 900,
        false, ""), "the span ending after the response is the HTTP call's twin");
    // OTel never dedupes against OTel: parallel framework calls alike in another trace all count.
    String other = "0af7651916cd43dd8448eb211c80319c";
    for (int i = 0; i < 3; i++) {
      assertTrue(GenAiCalls.record(attrs, "chat gpt-4o", other, "00000000000000d" + i, start.plusMillis(i), 900,
          false, ""), "parallel framework call " + i);
    }
  }

  /** A plain HTTP span is dropped without the processor reading its data or attributes. */
  @Test
  void aNonGenAiSpanIsSkippedWithoutReadingItsData() {
    AtomicInteger reads = new AtomicInteger();
    ReadableSpan span = (ReadableSpan) Proxy.newProxyInstance(getClass().getClassLoader(),
        new Class<?>[] {ReadableSpan.class}, (proxy, method, args) -> {
          switch (method.getName()) {
            case "toSpanData":
            case "getAttributes":
              reads.incrementAndGet();
              throw new IllegalStateException("must not be read");
            case "getName":
              return "GET /health";
            case "getSpanContext":
            case "getParentSpanContext":
              return SpanContext.getInvalid();
            case "getAttribute":
              return null;
            case "hashCode":
              return 1;
            case "equals":
              return proxy == args[0];
            default:
              return null;
          }
        });
    ApiLensGenAiSpanProcessor processor = new ApiLensGenAiSpanProcessor();
    processor.onEnd(span);
    assertEquals(0, reads.get());
    assertTrue(client.wires().isEmpty());
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> usageOf(LlmCallRecord r, RecordingClient c) {
    return (Map<String, Object>) r.toWire(c.config()).get("usage");
  }

  /**
   * Legacy completion keys from Gemini are candidatesTokenCount, which excludes thoughts, so
   * reasoning is not taken out of output again; current semconv totals include it and are.
   */
  @Test
  void geminiLegacyOutputAlreadyExcludesReasoning() {
    Map<String, Object> attrs = new HashMap<>();
    attrs.put("llm.request.type", "chat");
    attrs.put("gen_ai.system", "gcp.gemini");
    attrs.put("gen_ai.request.model", "gemini-2.5-pro");
    attrs.put("gen_ai.usage.prompt_tokens", 800L);
    attrs.put("gen_ai.usage.completion_tokens", 500L);
    attrs.put("gen_ai.usage.reasoning_tokens", 700L);
    Map<String, Object> usage = usageOf(GenAiCalls.toRecord(attrs, "t", "s", Instant.now(), 1, false, ""), client);
    assertEquals(500L, usage.get("output"));
    assertEquals(700L, usage.get("reasoning"));
    attrs.clear();
    attrs.put("gen_ai.operation.name", "generate_content");
    attrs.put("gen_ai.provider.name", "gcp.gemini");
    attrs.put("gen_ai.request.model", "gemini-2.5-pro");
    attrs.put("gen_ai.usage.output_tokens", 1200L);
    attrs.put("gen_ai.usage.reasoning.output_tokens", 700L);
    usage = usageOf(GenAiCalls.toRecord(attrs, "t", "s", Instant.now(), 1, false, ""), client);
    assertEquals(500L, usage.get("output"), "semconv totals include reasoning for every provider");
  }

  /** AI SDK v5 google: inputTokens includes cached content, outputTokens excludes thoughts. */
  @Test
  void vercelGoogleSubtractsCacheButNotReasoning() {
    Map<String, Object> attrs = new HashMap<>();
    attrs.put("ai.operationId", "ai.generateText.doGenerate");
    attrs.put("ai.model.provider", "google.generative-ai");
    attrs.put("ai.model.id", "gemini-2.5-flash");
    attrs.put("gen_ai.usage.input_tokens", 1000L);
    attrs.put("ai.usage.cachedInputTokens", 600L);
    attrs.put("gen_ai.usage.output_tokens", 90L);
    attrs.put("ai.usage.reasoningTokens", 40L);
    Map<String, Object> usage = usageOf(GenAiCalls.toRecord(attrs, "t", "s", Instant.now(), 1, false, ""), client);
    assertEquals(400L, usage.get("input"));
    assertEquals(90L, usage.get("output"));
    assertEquals(40L, usage.get("reasoning"));
  }

  /** AI SDK v5's Anthropic inputTokens excludes cache reads and writes already. */
  @Test
  void vercelAnthropicInputAlreadyExcludesCache() {
    Map<String, Object> attrs = new HashMap<>();
    attrs.put("ai.operationId", "ai.generateText.doGenerate");
    attrs.put("ai.model.provider", "anthropic.messages");
    attrs.put("ai.model.id", "claude-sonnet-4-5");
    attrs.put("gen_ai.usage.input_tokens", 300L); // mirrors ai.usage.inputTokens
    attrs.put("ai.usage.inputTokens", 300L);
    attrs.put("ai.usage.cachedInputTokens", 2000L);
    attrs.put("ai.usage.outputTokens", 90L);
    Map<String, Object> usage = usageOf(GenAiCalls.toRecord(attrs, "t", "s", Instant.now(), 1, false, ""), client);
    assertEquals(300L, usage.get("input"));
    assertEquals(2000L, usage.get("cache_read"));
  }

  /** Vercel embed spans report their tokens as ai.usage.tokens. */
  @Test
  void vercelEmbedReadsUsageTokens() {
    Map<String, Object> attrs = new HashMap<>();
    attrs.put("ai.operationId", "ai.embedMany.doEmbed");
    attrs.put("ai.model.provider", "openai.embedding");
    attrs.put("ai.model.id", "text-embedding-3-large");
    attrs.put("ai.usage.tokens", 64L);
    LlmCallRecord r = GenAiCalls.toRecord(attrs, "t", "s", Instant.now(), 1, false, "");
    assertEquals("embeddings", r.operation);
    assertEquals(64L, usageOf(r, client).get("input"));
  }

  private static Map<String, Object> chatSpan(String model) {
    Map<String, Object> attrs = embedSpan(model);
    attrs.put("gen_ai.operation.name", "chat");
    return attrs;
  }

  private static LlmCallRecord httpCallWithId(String traceId, String model, Instant start, String responseId) {
    LlmCallRecord r = httpCall(traceId, model, start);
    r.responseId = responseId;
    return r;
  }

  /**
   * Two-way dedupe: the client record arriving after its framework span. Still held on the
   * request, the span is replaced by the client record; already sent (outside a request), the
   * later client record is the one dropped. Either way one call goes out.
   */
  @Test
  void aClientRecordAfterItsSpanIsOneCall() {
    Instant start = Instant.parse("2026-12-02T10:00:02Z");
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      assertTrue(GenAiCalls.record(chatSpan("gpt-4o"), "chat gpt-4o", trace.traceId(), "00000000000000e1", start, 900,
          false, ""));
      LlmContext.dispatch(httpCall(trace.traceId(), "gpt-4o", start.plusMillis(4)), null);
    }
    LlmContext.stampRequest(client, trace, "POST", "/chat", "orders-api", "staging", ApiLensConsumer.empty());
    assertEquals(1, client.wires().size(), "one call: " + client.wires());
    assertEquals("http", client.only().get("capture_layer"), "the held span gave way to the client record");

    // Outside a request the span is sent at once; its client record arriving later is dropped.
    String other = "1af7651916cd43dd8448eb211c80319c";
    assertTrue(GenAiCalls.record(chatSpan("gpt-4o"), "chat gpt-4o", other, "00000000000000e2", start, 900, false, ""));
    LlmContext.dispatch(httpCallWithId(other, "gpt-4o", start.plusMillis(2), ""), null);
    assertEquals(2, client.wires().size(), "the late client twin of a sent span is not sent again");
  }

  /** A full memory evicts its oldest entries, never the recent ones (no clear of live ids or traces). */
  @Test
  void fillingTheMemoryPastItsCapKeepsRecentCalls() {
    Instant start = Instant.parse("2026-12-02T10:00:03Z");
    int ids = LlmContext.SEEN_MAX_IDS + 5;
    for (int i = 0; i < ids; i++) {
      LlmContext.dispatch(httpCallWithId("", "gpt-4o", start, "chatcmpl-fill-" + i), null);
    }
    int traces = LlmContext.SEEN_MAX_TRACES + 5;
    for (int i = 0; i < traces; i++) {
      LlmContext.dispatch(httpCall(String.format("%032x", i + 1), "gpt-4o", start), null);
    }
    int before = client.wires().size();
    for (int i = ids - 10; i < ids; i++) {
      Map<String, Object> attrs = chatSpan("gpt-4o");
      attrs.put("gen_ai.response.id", "chatcmpl-fill-" + i);
      assertTrue(!GenAiCalls.record(attrs, "chat gpt-4o", "", "00000000000000f1", start, 1, false, ""),
          "recent response id " + i + " is remembered");
    }
    for (int i = traces - 10; i < traces; i++) {
      assertTrue(!GenAiCalls.record(chatSpan("gpt-4o"), "chat gpt-4o", String.format("%032x", i + 1), "00000000000000f2",
          start.plusMillis(1), 1, false, ""), "recent trace " + i + " is remembered");
    }
    assertEquals(before, client.wires().size());
  }

  /**
   * Twins pair one to one: N parallel same-model calls without ids, each seen by both layers,
   * are N calls, and one more framework call alike in the same trace is its own call.
   */
  @Test
  void parallelCallsWithoutIdsPairOneToOne() {
    Instant start = Instant.parse("2026-12-02T10:00:04Z");
    String trace = "2af7651916cd43dd8448eb211c80319c";
    int n = 4;
    for (int i = 0; i < n; i++) {
      LlmContext.dispatch(httpCall(trace, "text-embedding-3-small", start.plusMillis(i)), null);
    }
    int recorded = 0;
    for (int i = 0; i <= n; i++) { // n twins plus one call only the framework saw
      if (GenAiCalls.record(embedSpan("text-embedding-3-small"), "embeddings", trace, "00000000000001" + i + "0",
          start.plusMillis(i), 5, false, "")) {
        recorded++;
      }
    }
    assertEquals(1, recorded, "only the extra framework call is new");
    assertEquals(n + 1, client.wires().size());

    // The other order: spans first (sent), then their client records.
    String trace2 = "3af7651916cd43dd8448eb211c80319c";
    for (int i = 0; i < n; i++) {
      assertTrue(GenAiCalls.record(embedSpan("text-embedding-3-small"), "embeddings", trace2, "00000000000002" + i + "0",
          start.plusMillis(i), 5, false, ""));
    }
    for (int i = 0; i < n; i++) {
      LlmContext.dispatch(httpCall(trace2, "text-embedding-3-small", start.plusMillis(i)), null);
    }
    assertEquals(2 * n + 1, client.wires().size());
  }
}
