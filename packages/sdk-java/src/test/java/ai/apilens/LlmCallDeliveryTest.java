package ai.apilens;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensClientTest.IngestServer;
import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmCall;
import ai.apilens.llm.LlmHttp;
import ai.apilens.llm.LlmProviders;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/** LLM calls have their own queue to {@code POST /v1/llm-calls}: never sampled, off after a 404. */
class LlmCallDeliveryTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
  }

  private static ApiLensClient client(IngestServer server) {
    ApiLensClient client = new ApiLensClient(ApiLensConfig.builder()
        .apiKey("test")
        .appId("orders-api")
        .baseUrl(server.url() + "/v1")
        .release("1.2.3")
        .sendHeartbeat(false)
        .sendMetadata(false)
        .captureResources(false)
        .registerShutdownHook(false)
        .maxRetries(0)
        .retryBackoffBase(Duration.ofMillis(1))
        .build());
    client.stop();
    ApiLensLlm.instrument(client);
    return client;
  }

  private static void makeCall() {
    LlmProviders.Target target = LlmHttp.target(URI.create("https://api.anthropic.com/v1/messages"));
    LlmCall call = LlmHttp.begin(target, name -> null,
        "{\"model\":\"claude-haiku-4-5\"}".getBytes(StandardCharsets.UTF_8), null, "", "");
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    byte[] body = ("{\"id\":\"msg_1\",\"model\":\"claude-haiku-4-5-20251001\",\"stop_reason\":\"end_turn\","
        + "\"usage\":{\"input_tokens\":9,\"output_tokens\":4}}").getBytes(StandardCharsets.UTF_8);
    call.feed(body, 0, body.length);
    call.complete();
  }

  @Test
  void callsArePostedToLlmCallsInTheIngestShape() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server);
      makeCall();
      assertEquals(1, client.queuedLlmCallCount());
      assertEquals(1, client.flushAll());
      assertEquals("/v1/llm-calls", server.paths().get(0));
      JsonNode call = JSON.readTree(server.bodies().get(0)).path("llm_calls").path(0);
      assertEquals("anthropic", call.path("provider").asText());
      assertEquals("claude-haiku-4-5", call.path("request_model").asText());
      assertEquals("orders-api", call.path("app_id").asText());
      assertEquals("production", call.path("environment").asText());
      assertEquals("none", call.path("attribution").asText());
      assertEquals("1.2.3", call.path("release").asText());
      assertEquals("http", call.path("capture_layer").asText());
      assertTrue(call.path("sdk").asText().startsWith("apilens-java-sdk/"));
      assertEquals(9, call.path("usage").path("input").asInt());
      // Ingest rejects rows older than 7 days or in the future.
      Instant at = Instant.parse(call.path("timestamp").asText());
      assertTrue(Duration.between(at, Instant.now()).abs().toSeconds() < 60);
      client.shutdown(false);
    }
  }

  @Test
  void everyCallIsQueued() throws Exception {
    // No sampler sits on the LLM call path: only capture switched off stops a call.
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server);
      for (int i = 0; i < 20; i++) {
        makeCall();
      }
      assertEquals(20, client.queuedLlmCallCount());
      client.shutdown(false);
    }
  }

  @Test
  void a404PausesLlmCallsForTenMinutesThenProbesAgain() throws Exception {
    try (IngestServer server = IngestServer.start(404)) {
      ApiLensClient client = client(server);
      long[] now = {1_000_000_000L};
      client.nanoClock = () -> now[0];
      makeCall();
      client.flushAll();
      assertFalse(client.llmCallsSupported());
      makeCall();
      assertEquals(0, client.queuedLlmCallCount());
      assertEquals(1L, client.dropCounts().get(ApiLensClient.DROP_NON_RETRYABLE));
      assertEquals(Map.of(ApiLensClient.DROP_NON_RETRYABLE, 1L), client.unreportedDrops().get("llm_calls"));
      // Ten minutes later the server may have been upgraded: the next call is queued and sent.
      now[0] += Duration.ofMinutes(10).toNanos();
      assertTrue(client.llmCallsSupported());
      makeCall();
      assertEquals(1, client.queuedLlmCallCount());
      assertEquals(1, client.flushAll());
      assertTrue(client.llmCallsSupported());
      assertEquals(2, server.paths().stream().filter("/v1/llm-calls"::equals).count());
      client.shutdown(false);
    }
  }

  @Test
  void captureLlmCallsOffNeverInstruments() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = new ApiLensClient(ApiLensConfig.builder()
          .apiKey("test")
          .baseUrl(server.url() + "/v1")
          .captureLlmCalls(false)
          .sendHeartbeat(false)
          .sendMetadata(false)
          .captureResources(false)
          .registerShutdownHook(false)
          .build());
      ApiLensLlm.instrument(client);
      assertFalse(ApiLensLlm.isInstrumented());
      client.shutdown(false);
    }
  }

  @Test
  void configReadsTheEnvSwitch() {
    ApiLensConfig off = ApiLensConfig.builderFromEnv(Map.of("APILENS_CAPTURE_LLM_CALLS", "0")).apiKey("k").build();
    // The builder flag is read from the map; the process env kill switch is not set in tests.
    assertFalse(off.captureLlmCalls());
    assertTrue(ApiLensConfig.builder().apiKey("k").build().captureLlmCalls());
    assertEquals("llm-calls", ApiLensConfig.builder().apiKey("k").build().llmCallsPath());
  }
}
