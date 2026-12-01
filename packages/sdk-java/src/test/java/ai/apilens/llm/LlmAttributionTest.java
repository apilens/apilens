package ai.apilens.llm;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLens;
import ai.apilens.ApiLensConsumer;
import ai.apilens.TraceContext;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class LlmAttributionTest {
  private static final String CHAT_BODY =
      "{\"id\":\"chatcmpl-%s\",\"model\":\"%s\",\"choices\":[{\"finish_reason\":\"stop\",\"message\":{\"content\":\"ok\"}}],"
          + "\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2}}";

  private RecordingClient client;

  @BeforeEach
  void setUp() {
    client = new RecordingClient(Map.of());
    ApiLensLlm.instrument(client);
  }

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
  }

  /** Starts an OpenAI chat call now (its origin is captured here). */
  private static LlmCall start(String model) {
    LlmProviders.Target target = LlmProviders.match("api.openai.com", "/v1/chat/completions", null);
    byte[] request = ("{\"model\":\"" + model + "\"}").getBytes(StandardCharsets.UTF_8);
    return LlmHttp.begin(target, name -> null, request, null, "", "");
  }

  private static void respond(LlmCall call, String id, String model) {
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    byte[] body = String.format(CHAT_BODY, id, model).getBytes(StandardCharsets.UTF_8);
    call.feed(body, 0, body.length);
    call.complete();
  }

  private static void makeCall(String id) {
    respond(start("gpt-4o"), id, "gpt-4o");
  }

  @Test
  void aCallOutsideARequestOrJobIsUnattributed() {
    makeCall("a");
    Map<String, Object> wire = client.only();
    assertEquals("none", wire.get("attribution"));
    assertEquals("orders-api", wire.get("app_id"));
    assertEquals("staging", wire.get("environment"));
    assertFalse(wire.containsKey("method"));
  }

  @Test
  void aCallInAJobIsAttributedToTheJob() {
    try (LlmContext.Scope ignored = ApiLens.job("nightly_digest")) {
      makeCall("b");
    }
    Map<String, Object> wire = client.only();
    assertEquals("job", wire.get("attribution"));
    assertEquals("nightly_digest", wire.get("job_name"));
    // The scope is gone.
    client.clear();
    makeCall("c");
    assertEquals("none", client.only().get("attribution"));
  }

  @Test
  void attributionIsCapturedWhenTheCallStartsNotWhenItFinishes() {
    LlmCall call;
    try (LlmContext.Scope ignored = ApiLensLlm.job("embed_documents")) {
      call = start("gpt-4o");
    }
    // A stream read after the job's scope closed still belongs to the job.
    respond(call, "d", "gpt-4o");
    assertEquals("embed_documents", client.only().get("job_name"));
  }

  @Test
  void requestCallsAreHeldThenStampedWithTheEndpointAndTheConsumerSetAfterTheCall() {
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      ApiLens.setConversation("chat-1");
      ApiLens.setAgent("support-bot");
      makeCall("e");
    }
    assertTrue(client.wires().isEmpty(), "held until the request is captured");
    // The consumer is only known now (set after the LLM call).
    LlmContext.stampRequest(client, trace, "post", "/summarize/{id}", "orders-api", "staging",
        ApiLensConsumer.of("acme", "Acme Inc", "enterprise"));
    Map<String, Object> wire = client.only();
    assertEquals("request", wire.get("attribution"));
    assertEquals("POST", wire.get("method"));
    assertEquals("/summarize/{id}", wire.get("path"));
    assertEquals("acme", wire.get("consumer_id"));
    assertEquals("Acme Inc", wire.get("consumer_name"));
    assertEquals("enterprise", wire.get("consumer_group"));
    assertEquals(trace.traceId(), wire.get("trace_id"));
    assertEquals("chat-1", wire.get("conversation_id"));
    assertEquals("support-bot", wire.get("agent_name"));
    assertEquals(false, wire.get("after_response"));
  }

  @Test
  void aCallFinishingAfterTheRequestWasCapturedIsStampedAndFlaggedAfterResponse() {
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    LlmCall call;
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      call = start("gpt-4o");
    }
    LlmContext.stampRequest(client, trace, "GET", "/stream", "", "", ApiLensConsumer.of("acme"));
    LlmContext.endRequest(trace);
    respond(call, "f", "gpt-4o");
    Map<String, Object> wire = client.only();
    assertEquals("request", wire.get("attribution"));
    assertEquals("/stream", wire.get("path"));
    assertEquals(true, wire.get("after_response"));
  }

  @Test
  void callsOfARequestThatWasNeverCapturedGoOutUnattributed() {
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      makeCall("g");
    }
    LlmContext.endRequest(trace);
    Map<String, Object> wire = client.only();
    assertEquals("none", wire.get("attribution"));
    assertEquals(trace.traceId(), wire.get("trace_id"));
  }

  @Test
  void aRequestKeepsFiveHundredCallsAndFoldsTheRestPerPriceKey() {
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      for (int i = 0; i < LlmContext.MAX_LLM_CALLS_PER_REQUEST + 7; i++) {
        makeCall("h" + i);
      }
      // A second model past the cap gets its own overflow row.
      respond(start("gpt-4o-mini"), "m1", "gpt-4o-mini");
      respond(start("gpt-4o-mini"), "m2", "gpt-4o-mini");
    }
    LlmContext.stampRequest(client, trace, "POST", "/loop", "", "", ApiLensConsumer.empty());
    List<Map<String, Object>> wires = client.wires();
    assertEquals(LlmContext.MAX_LLM_CALLS_PER_REQUEST + 2, wires.size());
    List<Map<String, Object>> overflow = wires.stream().filter(w -> "overflow".equals(w.get("finish_reason"))).toList();
    assertEquals(2, overflow.size());
    Map<String, Object> gpt4o = overflow.stream().filter(w -> "gpt-4o".equals(w.get("response_model"))).findFirst()
        .orElseThrow();
    // Seven calls folded into one row: no tokens lost.
    assertEquals(70L, ((Map<?, ?>) gpt4o.get("usage")).get("input"));
    assertEquals(14L, ((Map<?, ?>) gpt4o.get("usage")).get("output"));
    assertFalse(gpt4o.containsKey("response_id"));
    Map<String, Object> mini = overflow.stream().filter(w -> "gpt-4o-mini".equals(w.get("response_model")))
        .findFirst().orElseThrow();
    assertEquals(20L, ((Map<?, ?>) mini.get("usage")).get("input"));
    overflow.forEach(w -> assertEquals("/loop", w.get("path")));
  }

  @Test
  void overflowRowsNeverMixUnitKindsOrClaimAPartialGatewayCost() {
    LlmContext.State state = new LlmContext.State();
    state.count = LlmContext.MAX_LLM_CALLS_PER_REQUEST;
    TraceContext trace = TraceContext.begin("");
    trace.llmState(state);
    LlmContext.Origin origin = new LlmContext.Origin(trace, "", "", "", null);
    LlmCallRecord searched = record("gpt-4.1", 1, "web_search_call", 0.01);
    LlmCallRecord plain = record("gpt-4.1", 0, "", null);
    LlmCallRecord searchedAgain = record("gpt-4.1", 2, "web_search_call", null);
    LlmContext.dispatch(searched, origin);
    LlmContext.dispatch(plain, origin);
    LlmContext.dispatch(searchedAgain, origin);
    assertEquals(2, state.overflow.size());
    LlmCallRecord withUnits = state.overflow.values().stream().map(LlmContext.Held::record)
        .filter(r -> r.unitKind.equals("web_search_call")).findFirst().orElseThrow();
    assertEquals(3.0, withUnits.units);
    // One folded call had a gateway cost, the other none: priced from tokens instead.
    assertNull(withUnits.providerCostUsd);
  }

  private static LlmCallRecord record(String model, double units, String unitKind, Double cost) {
    LlmCallRecord r = new LlmCallRecord();
    r.provider = "openai";
    r.requestModel = model;
    r.responseModel = model;
    r.operation = "responses";
    r.units = units;
    r.unitKind = unitKind;
    r.providerCostUsd = cost;
    r.input = 5;
    return r;
  }

  @Test
  void executorTasksKeepTheRequestForLlmCallsOnly() throws Exception {
    ExecutorService pool = ApiLensExecutors.wrap(Executors.newSingleThreadExecutor());
    try {
      TraceContext trace = TraceContext.begin("");
      LlmContext.beginRequest(trace);
      AtomicReference<String> workerTrace = new AtomicReference<>();
      try (TraceContext.Scope ignored = trace.makeCurrent()) {
        ApiLens.setConversation("chat-9");
        pool.submit(() -> {
          // The request trace is not made current: the worker's own calls are not its spans.
          workerTrace.set(TraceContext.currentTraceId());
          makeCall("w");
        }).get(5, TimeUnit.SECONDS);
      }
      assertEquals("", workerTrace.get());
      assertTrue(client.wires().isEmpty(), "the worker's call is held for its request");
      LlmContext.stampRequest(client, trace, "POST", "/fanout", "", "", ApiLensConsumer.of("acme"));
      Map<String, Object> wire = client.only();
      assertEquals("request", wire.get("attribution"));
      assertEquals("/fanout", wire.get("path"));
      assertEquals("acme", wire.get("consumer_id"));
      assertEquals("chat-9", wire.get("conversation_id"));
      // The worker thread is clean afterwards.
      client.clear();
      pool.submit(() -> makeCall("x")).get(5, TimeUnit.SECONDS);
      assertEquals("none", client.only().get("attribution"));
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void executorTasksKeepTheJob() throws Exception {
    ExecutorService pool = ApiLensExecutors.wrap(Executors.newSingleThreadExecutor());
    try {
      try (LlmContext.Scope ignored = ApiLens.job("reindex")) {
        pool.submit(() -> makeCall("j")).get(5, TimeUnit.SECONDS);
      }
      assertEquals("reindex", client.only().get("job_name"));
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void propagatedAttributionCarriesTheEnqueuingRequestsIds() {
    try (LlmContext.Scope job = ApiLensLlm.job("send_digest");
        LlmContext.Scope ignored = ApiLensLlm.propagated(Map.of(
            "trace_id", "0af7651916cd43dd8448eb211c80319c", "consumer_id", "acme", "email", "not carried"))) {
      makeCall("p");
    }
    Map<String, Object> wire = client.only();
    assertEquals("propagated", wire.get("attribution"));
    assertEquals("acme", wire.get("consumer_id"));
    assertEquals("send_digest", wire.get("job_name"));
    assertEquals("0af7651916cd43dd8448eb211c80319c", wire.get("trace_id"));
  }

  @Test
  void nothingIsRecordedWhenNotInstrumented() {
    ApiLensLlm.uninstrument();
    assertNull(LlmHttp.target(java.net.URI.create("https://api.openai.com/v1/chat/completions")));
    makeCall("z");
    assertTrue(client.wires().isEmpty());
  }
}
