package ai.apilens.spring;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensConfig;
import ai.apilens.HeartbeatStub;
import ai.apilens.HeartbeatStub.Reply;
import ai.apilens.SampleDecision;
import ai.apilens.TraceContext;
import ai.apilens.http.ApiLensHttpTracing;
import ai.apilens.http.ApiLensHttpTracing.OutboundSpan;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.FilterChain;
import jakarta.servlet.http.HttpServletResponse;
import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.UnaryOperator;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.server.MockServerWebExchange;
import reactor.core.publisher.Mono;

/**
 * Trace-consistent sampling through both filters (ADR 0018): the decision follows the trace id and
 * the trace's rate, the rate travels in {@code tracestate}, the outgoing {@code traceparent} flag
 * tells the truth, and every stored span carries the probability it was stored with.
 */
class TraceConsistentSamplingFilterTest {
  // The last 13 hex digits decide. R = 1: kept at any rate above zero.
  private static final String KEPT_ALWAYS = "4bf92f3577b34da6a3a0000000000001";
  // R = 2^51 - 1: kept at 0.5 and above, dropped below.
  private static final String KEPT_AT_HALF = "4bf92f3577b34da6a3a7ffffffffffff";
  // R = 2^51: dropped at 0.5, kept above.
  private static final String DROPPED_AT_HALF = "4bf92f3577b34da6a3a8000000000000";

  private enum Kind { SERVLET, WEBFLUX }

  /** One request through a filter: what it stored and what its outbound call would send. */
  private record Result(JsonNode record, List<JsonNode> spans, String traceparent, String tracestate) {
    boolean sampled() {
      return record.get("sampled").asBoolean();
    }
  }

  private record Call(String traceId, String tracestate, int status, long sleepMs) {
    static Call of(String traceId) {
      return new Call(traceId, null, 200, 0);
    }

    Call tracestate(String value) {
      return new Call(traceId, value, status, sleepMs);
    }

    Call status(int value) {
      return new Call(traceId, tracestate, value, sleepMs);
    }

    Call slow() {
      return new Call(traceId, tracestate, status, 1100);
    }
  }

  private static ApiLensClient client(HeartbeatStub stub) {
    ApiLensClient client = new ApiLensClient(ApiLensConfig.builder()
        .apiKey("test")
        .appId("orders-api")
        .baseUrl(stub.baseUrl())
        .compress(false)
        .batchSize(10)
        .sendMetadata(false)
        .retryBackoffBase(Duration.ofMillis(1))
        .build());
    client.stop();
    return client;
  }

  /** A client whose remote policy is {@code policy} (the raw heartbeat response member). */
  private static ApiLensClient client(HeartbeatStub stub, String policy) {
    stub.heartbeatReplies(Reply.ok("{\"policy\":" + policy + "}"));
    ApiLensClient client = client(stub);
    assertTrue(client.sendHeartbeat());
    return client;
  }

  private static String policy(String extra) {
    return "{\"enabled\":true,\"sample_rate\":1,\"capture_headers\":true,\"capture_request_body\":true,"
        + "\"capture_response_body\":true,\"max_payload_bytes\":null" + (extra.isEmpty() ? "" : "," + extra) + "}";
  }

  private static void sleep(long ms) {
    if (ms <= 0) {
      return;
    }
    try {
      Thread.sleep(ms);
    } catch (InterruptedException ex) {
      Thread.currentThread().interrupt();
    }
  }

  private static Result run(
      Kind kind, HeartbeatStub stub, ApiLensClient client, UnaryOperator<ApiLensSpringOptions.Builder> configure,
      Call call) throws Exception {
    ApiLensSpringOptions options = configure.apply(ApiLensSpringOptions.builder()).build();
    ApiLensHttpTracing http = ApiLensHttpTracing.of(client);
    String[] sent = new String[2];
    String traceparent = call.traceId() == null ? null : "00-" + call.traceId() + "-00f067aa0ba902b7-01";
    int before = stub.received().size();
    if (kind == Kind.SERVLET) {
      MockHttpServletRequest request = new MockHttpServletRequest("GET", "/orders/42");
      request.setAttribute("org.springframework.web.servlet.HandlerMapping.bestMatchingPattern", "/orders/{id}");
      if (traceparent != null) {
        request.addHeader("traceparent", traceparent);
      }
      if (call.tracestate() != null) {
        request.addHeader("tracestate", call.tracestate());
      }
      FilterChain chain = (req, res) -> {
        OutboundSpan span = http.start("GET", URI.create("http://inventory.internal/stock/42"));
        sent[0] = span.traceparent();
        sent[1] = span.tracestate("vendor=x");
        span.end(200, null);
        sleep(call.sleepMs());
        ((HttpServletResponse) res).setStatus(call.status());
      };
      new ApiLensSpringFilter(client, options).doFilter(request, new MockHttpServletResponse(), chain);
    } else {
      MockServerHttpRequest.BaseBuilder<?> request = MockServerHttpRequest.get("/orders/42");
      if (traceparent != null) {
        request.header("traceparent", traceparent);
      }
      if (call.tracestate() != null) {
        request.header("tracestate", call.tracestate());
      }
      MockServerWebExchange exchange = MockServerWebExchange.from(request.build());
      new ApiLensWebFilter(client, options).filter(exchange, ex -> Mono.deferContextual(context -> {
        TraceContext trace = context.get(TraceContext.class);
        OutboundSpan span = http.start(trace, "GET", URI.create("http://inventory.internal/stock/42"));
        sent[0] = span.traceparent();
        sent[1] = span.tracestate("vendor=x");
        span.end(200, null);
        sleep(call.sleepMs());
        ex.getResponse().setStatusCode(HttpStatus.valueOf(call.status()));
        return Mono.<Void>empty();
      })).block();
    }
    client.flushAll();

    List<JsonNode> records = new ArrayList<>();
    List<JsonNode> spans = new ArrayList<>();
    for (HeartbeatStub.Received received : stub.received().subList(before, stub.received().size())) {
      collect(received.body(), "raw_path", records);
      collect(received.body(), "parent_span_id", spans);
    }
    assertEquals(1, records.size(), kind + ": one request record, sampled or not");
    assertNotNull(sent[0], "the handler ran");
    if (call.traceId() != null) {
      assertEquals(call.traceId(), records.get(0).get("trace_id").asText());
      assertTrue(sent[0].startsWith("00-" + call.traceId() + "-"), sent[0]);
    }
    return new Result(records.get(0), spans, sent[0], sent[1]);
  }

  private static void collect(JsonNode node, String field, List<JsonNode> out) {
    if (node.isObject() && node.has(field)) {
      out.add(node);
      return;
    }
    node.forEach(child -> collect(child, field, out));
  }

  /** Every stored span of the request carries {@code rate}; 1 is written as no field at all. */
  private static void assertSpanRate(Kind kind, Result result, double rate) {
    assertEquals(2, result.spans().size(), kind + ": the server span and the outbound call: " + result.spans());
    for (JsonNode span : result.spans()) {
      assertEquals(result.record().get("trace_id").asText(), span.get("trace_id").asText());
      if (rate == 1.0) {
        assertFalse(span.has("sample_rate"), kind + ": a rate of 1 is left out: " + span);
      } else {
        assertEquals(rate, span.get("sample_rate").asDouble(), kind + ": " + span);
      }
    }
  }

  @Test
  void theSameTraceIdGetsTheSameDecisionEveryTime() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub);
        Map<String, Boolean> expected = new LinkedHashMap<>();
        expected.put(KEPT_ALWAYS, true);
        expected.put(KEPT_AT_HALF, true);
        expected.put(DROPPED_AT_HALF, false);
        for (int round = 0; round < 2; round++) {
          for (Map.Entry<String, Boolean> entry : expected.entrySet()) {
            Result result = run(kind, stub, client, options -> options.sampleRate(0.5), Call.of(entry.getKey()));
            assertEquals(entry.getValue(), result.sampled(), kind + " " + entry.getKey() + " round " + round);
            assertEquals(entry.getValue() ? 2 : 0, result.spans().size());
          }
        }
        client.shutdown(false);
      }
    }
  }

  @Test
  void anIncomingRateOverridesTheLocalRateAndIsPassedOn() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub);
        // Locally nothing is sampled, but the trace started upstream at 0.75.
        Result kept = run(kind, stub, client, options -> options.sampleRate(0.0),
            Call.of(DROPPED_AT_HALF).tracestate("other=y, apilens=r:0.75"));
        assertTrue(kept.sampled(), kind + ": the root's rate decides");
        assertTrue(kept.traceparent().endsWith("-01"), kept.traceparent());
        assertEquals("apilens=r:0.75,vendor=x", kept.tracestate());
        assertSpanRate(kind, kept, 0.75);

        // Locally everything is sampled, but the trace started upstream at 0.25.
        Result dropped = run(kind, stub, client, options -> options.sampleRate(1.0),
            Call.of(KEPT_AT_HALF).tracestate("apilens=r:0.25"));
        assertFalse(dropped.sampled(), kind + ": the root's rate decides");
        assertTrue(dropped.traceparent().endsWith("-00"), dropped.traceparent());
        assertEquals("apilens=r:0.25,vendor=x", dropped.tracestate());
        assertTrue(dropped.spans().isEmpty());

        // A member that is not a rate is ignored: the local rate decides and is what travels on.
        Result malformed = run(kind, stub, client, options -> options.sampleRate(0.5),
            Call.of(KEPT_AT_HALF).tracestate("apilens=r:1.5"));
        assertTrue(malformed.sampled());
        assertEquals("apilens=r:0.5,vendor=x", malformed.tracestate());
        assertSpanRate(kind, malformed, 0.5);
        client.shutdown(false);
      }
    }
  }

  @Test
  void continueTraceSamplingOffKeepsTheLocalRate() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub);
        Result kept = run(kind, stub, client, options -> options.sampleRate(1.0).continueTraceSampling(false),
            Call.of(KEPT_AT_HALF).tracestate("apilens=r:0"));
        assertTrue(kept.sampled(), kind + ": the incoming rate is not read");
        assertTrue(kept.traceparent().endsWith("-01"));
        assertEquals("apilens=r:1,vendor=x", kept.tracestate(), "this service's own rate travels on");
        assertSpanRate(kind, kept, 1.0);

        Result dropped = run(kind, stub, client, options -> options.sampleRate(0.0).continueTraceSampling(false),
            Call.of(KEPT_ALWAYS).tracestate("apilens=r:1"));
        assertFalse(dropped.sampled());
        assertTrue(dropped.traceparent().endsWith("-00"));
        assertEquals("apilens=r:0,vendor=x", dropped.tracestate());
        client.shutdown(false);
      }
    }
  }

  @Test
  void theRemoteRateNarrowsTheDecisionButNotTheRatePassedOn() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub, policy("").replace("\"sample_rate\":1", "\"sample_rate\":0.5"));
        assertEquals(0.5, client.remotePolicy().sampleRate());

        Result dropped = run(kind, stub, client, options -> options.sampleRate(1.0), Call.of(DROPPED_AT_HALF));
        assertFalse(dropped.sampled(), kind + ": min(1, 0.5) decides");
        assertTrue(dropped.traceparent().endsWith("-00"));
        assertEquals("apilens=r:1,vendor=x", dropped.tracestate(), "the trace's rate, not the capped one");

        Result kept = run(kind, stub, client, options -> options.sampleRate(1.0), Call.of(KEPT_AT_HALF));
        assertTrue(kept.sampled());
        assertTrue(kept.traceparent().endsWith("-01"));
        assertEquals("apilens=r:1,vendor=x", kept.tracestate());
        assertSpanRate(kind, kept, 0.5);

        Result incoming = run(kind, stub, client, options -> options.sampleRate(1.0),
            Call.of(DROPPED_AT_HALF).tracestate("apilens=r:0.75"));
        assertFalse(incoming.sampled(), kind + ": min(0.75, 0.5) decides");
        assertEquals("apilens=r:0.75,vendor=x", incoming.tracestate());

        // The cap never raises a lower rate.
        Result lower = run(kind, stub, client, options -> options.sampleRate(0.25), Call.of(KEPT_AT_HALF));
        assertFalse(lower.sampled(), kind + ": min(0.25, 0.5) decides");
        Result lowerKept = run(kind, stub, client, options -> options.sampleRate(0.25), Call.of(KEPT_ALWAYS));
        assertSpanRate(kind, lowerKept, 0.25);
        client.shutdown(false);
      }
    }
  }

  @Test
  void theOutgoingFlagIsTruthfulWithoutAnIncomingTrace() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub);
        Result dropped = run(kind, stub, client, options -> options.sampleRate(0.0), new Call(null, null, 200, 0));
        assertFalse(dropped.sampled());
        assertTrue(dropped.traceparent().matches("00-[0-9a-f]{32}-[0-9a-f]{16}-00"), dropped.traceparent());
        assertEquals("apilens=r:0,vendor=x", dropped.tracestate());

        Result kept = run(kind, stub, client, options -> options.sampleRate(1.0), new Call(null, null, 200, 0));
        assertTrue(kept.traceparent().matches("00-[0-9a-f]{32}-[0-9a-f]{16}-01"), kept.traceparent());
        assertEquals("apilens=r:1,vendor=x", kept.tracestate());

        // A request callback's verdict is known at request start, so the flag follows it.
        Result callbackDrop = run(kind, stub, client,
            options -> options.sampleRate(1.0).sampleOnRequest(info -> SampleDecision.DROP), Call.of(KEPT_ALWAYS));
        assertTrue(callbackDrop.traceparent().endsWith("-00"), callbackDrop.traceparent());
        Result callbackKeep = run(kind, stub, client,
            options -> options.sampleRate(0.0).sampleOnRequest(info -> SampleDecision.KEEP), Call.of(DROPPED_AT_HALF));
        assertTrue(callbackKeep.traceparent().endsWith("-01"), callbackKeep.traceparent());
        client.shutdown(false);
      }
    }
  }

  @Test
  void spansCarryTheProbabilityTheyWereStoredWith() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub);
        UnaryOperator<ApiLensSpringOptions.Builder> half = options -> options.sampleRate(0.5);

        // Kept by the rate: the effective rate, on the server span and on its children.
        assertSpanRate(kind, run(kind, stub, client, half, Call.of(KEPT_AT_HALF)), 0.5);

        // Failed: always kept, so 1, whatever the draw would have said.
        Result failedOut = run(kind, stub, client, half, Call.of(DROPPED_AT_HALF).status(500));
        assertSpanRate(kind, failedOut, 1.0);
        assertSpanRate(kind, run(kind, stub, client, half, Call.of(KEPT_AT_HALF).status(503)), 1.0);

        // A callback's KEEP with no remote cap: stored with certainty, so 1.
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(0.5).sampleOnRequest(info -> SampleDecision.KEEP),
            Call.of(DROPPED_AT_HALF)), 1.0);
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(0.5).sampleOnResponse(info -> SampleDecision.KEEP),
            Call.of(DROPPED_AT_HALF)), 1.0);
        // A callback's probability is the rate the detail was stored with, not the trace's rate.
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(0.25).sampleOnRequest(info -> SampleDecision.probability(0.75)),
            Call.of(DROPPED_AT_HALF)), 0.75);
        // At the response stage a probability narrows what the request stage decided at, and a
        // KEEP leaves it.
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(1.0).sampleOnRequest(info -> SampleDecision.probability(0.75))
                .sampleOnResponse(info -> SampleDecision.probability(0.5)),
            Call.of(KEPT_AT_HALF)), 0.5);
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(1.0).sampleOnRequest(info -> SampleDecision.probability(0.75))
                .sampleOnResponse(info -> SampleDecision.KEEP),
            Call.of(DROPPED_AT_HALF)), 0.75);
        // An undecided callback leaves the rate in charge.
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(0.5).sampleOnRequest(info -> SampleDecision.UNDECIDED)
                .sampleOnResponse(info -> SampleDecision.UNDECIDED),
            Call.of(KEPT_AT_HALF)), 0.5);

        // Slow and kept for it: 1, whether or not the rate would have kept it too.
        Result slowOut = run(kind, stub, client, half, Call.of(DROPPED_AT_HALF).slow());
        assertFalse(slowOut.sampled(), "the record's own flag does not change");
        assertSpanRate(kind, slowOut, 1.0);
        assertSpanRate(kind, run(kind, stub, client, half, Call.of(KEPT_AT_HALF).slow()), 1.0);
        client.shutdown(false);
      }
    }
  }

  @Test
  void theRemoteRateNarrowsCallbackVerdictsAndIsWhatTheirSpansCarry() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub, policy("").replace("\"sample_rate\":1", "\"sample_rate\":0.5"));
        UnaryOperator<ApiLensSpringOptions.Builder> keep =
            options -> options.sampleRate(1.0).sampleOnRequest(info -> SampleDecision.KEEP);
        // A KEEP under a remote cap is decided on the trace id at the cap.
        assertSpanRate(kind, run(kind, stub, client, keep, Call.of(KEPT_AT_HALF)), 0.5);
        Result dropped = run(kind, stub, client, keep, Call.of(DROPPED_AT_HALF));
        assertFalse(dropped.sampled(), kind + ": the cap narrows a callback's KEEP");
        assertTrue(dropped.traceparent().endsWith("-00"), dropped.traceparent());
        assertTrue(dropped.spans().isEmpty());

        // A probability is capped: min(0.75, 0.5), and min(0.25, 0.5).
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(1.0).sampleOnRequest(info -> SampleDecision.probability(0.75)),
            Call.of(KEPT_AT_HALF)), 0.5);
        assertFalse(run(kind, stub, client,
            options -> options.sampleRate(1.0).sampleOnRequest(info -> SampleDecision.probability(0.75)),
            Call.of(DROPPED_AT_HALF)).sampled());
        assertSpanRate(kind, run(kind, stub, client,
            options -> options.sampleRate(1.0).sampleOnRequest(info -> SampleDecision.probability(0.25)),
            Call.of(KEPT_ALWAYS)), 0.25);

        // The response stage: a KEEP for a request the rate had not decided is kept at the cap.
        UnaryOperator<ApiLensSpringOptions.Builder> keepOnResponse =
            options -> options.sampleRate(0.25).sampleOnResponse(info -> SampleDecision.KEEP);
        assertSpanRate(kind, run(kind, stub, client, keepOnResponse, Call.of(KEPT_AT_HALF)), 0.5);
        assertFalse(run(kind, stub, client, keepOnResponse, Call.of(DROPPED_AT_HALF)).sampled());

        // Failed requests stay at 1 whatever the cap.
        assertSpanRate(kind, run(kind, stub, client, keep, Call.of(DROPPED_AT_HALF).status(500)), 1.0);
        client.shutdown(false);
      }
    }
  }

  @Test
  void remoteKeepSlowTracesOffDropsASlowSampledOutRequestsSpans() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient client = client(stub, policy("\"keep_slow_traces\":false"));
        assertFalse(client.remotePolicy().keepSlowTraces());
        Result slow = run(kind, stub, client, options -> options.sampleRate(0.5), Call.of(DROPPED_AT_HALF).slow());
        assertFalse(slow.sampled());
        assertTrue(slow.spans().isEmpty(), kind + ": the remote switch narrows keepSlowTraces: " + slow.spans());
        // A request the rate keeps is not affected, and is weighted by the rate again.
        assertSpanRate(kind, run(kind, stub, client, options -> options.sampleRate(0.5),
            Call.of(KEPT_AT_HALF).slow()), 0.5);
        client.shutdown(false);
      }
    }
  }

  @Test
  void remoteSlowTraceMsRaisesTheFloor() throws Exception {
    for (Kind kind : Kind.values()) {
      try (HeartbeatStub stub = HeartbeatStub.start()) {
        ApiLensClient raised = client(stub, policy("\"keep_slow_traces\":true,\"slow_trace_ms\":5000"));
        assertEquals(5000, raised.remotePolicy().slowTraceMs());
        Result under = run(kind, stub, raised, options -> options.sampleRate(0.0), Call.of(KEPT_ALWAYS).slow());
        assertTrue(under.spans().isEmpty(), kind + ": 1.1 s is under the 5 s floor: " + under.spans());
        raised.shutdown(false);

        // The lowest allowed value is the built-in floor, and an out-of-range one is ignored.
        for (String floor : List.of("1000", "10", "\"5000\"", "null")) {
          ApiLensClient client = client(stub, policy("\"slow_trace_ms\":" + floor));
          assertTrue(client.remotePolicy().keepSlowTraces(), "a missing keep_slow_traces narrows nothing");
          Result over = run(kind, stub, client, options -> options.sampleRate(0.0), Call.of(KEPT_ALWAYS).slow());
          assertFalse(over.sampled());
          assertSpanRate(kind, over, 1.0);
          client.shutdown(false);
        }
      }
    }
  }

  @Test
  void continueTraceSamplingIsOnByDefaultAndSetByPropertyAndEnvironment() {
    assertTrue(ApiLensSpringOptions.builder().build().continueTraceSampling());
    assertFalse(ApiLensSpringOptions.builder().continueTraceSampling(false).build().continueTraceSampling());
    assertFalse(ApiLensSpringOptions.builder().continueTraceSampling(false).build().toBuilder().build()
        .continueTraceSampling());

    ApiLensProperties properties = new ApiLensProperties();
    properties.setApiKey("test");
    assertTrue(properties.toSpringOptions().continueTraceSampling());
    properties.setContinueTraceSampling(false);
    assertFalse(properties.toSpringOptions().continueTraceSampling());

    assertTrue(ApiLensSpringOptions.fromEnv(Map.of()).continueTraceSampling());
    assertFalse(ApiLensSpringOptions.fromEnv(Map.of("APILENS_CONTINUE_TRACE_SAMPLING", "false"))
        .continueTraceSampling());
    assertTrue(ApiLensSpringOptions.fromEnv(Map.of("APILENS_CONTINUE_TRACE_SAMPLING", "true"))
        .continueTraceSampling());
  }
}
