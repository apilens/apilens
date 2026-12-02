package ai.apilens.llm;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.llm.LlmTestSupport.RecordingClient;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class LlmCallTest {
  private RecordingClient client;

  @BeforeEach
  void setUp() {
    client = new RecordingClient(Map.of("llm-gateway.internal:4000", "litellm"));
    ApiLensLlm.instrument(client);
  }

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
  }

  private static LlmCall call(String host, String path, String request) {
    LlmProviders.Target target = LlmProviders.match(host, path, Map.of("llm-gateway.internal:4000", "litellm"));
    return LlmHttp.begin(target, name -> null, request.getBytes(StandardCharsets.UTF_8), null, "", "");
  }

  private static void feed(LlmCall call, String text) {
    byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
    call.feed(bytes, 0, bytes.length);
  }

  @Test
  void recognisesProvidersByHostAndPath() {
    assertEquals("openai", LlmProviders.match("api.openai.com", "/v1/chat/completions", null).provider());
    assertEquals("azure", LlmProviders.match("x.openai.azure.com", "/openai/deployments/d/chat/completions", null)
        .provider());
    assertEquals("vertex_ai", LlmProviders.match("us-central1-aiplatform.googleapis.com",
        "/v1/projects/p/locations/l/publishers/google/models/gemini-2.5-pro:generateContent", null).provider());
    assertEquals("bedrock", LlmProviders.match("bedrock-runtime.us-east-1.amazonaws.com",
        "/model/anthropic.claude-3-5-sonnet-20240620-v1%3A0/converse", null).provider());
    assertEquals("litellm", LlmProviders.match("llm-gateway.internal:4000", "/v1/chat/completions",
        Map.of("llm-gateway.internal:4000", "litellm")).provider());
    // Not a provider host, or not an LLM API path.
    assertNull(LlmProviders.match("api.github.com", "/v1/chat/completions", null));
    assertNull(LlmProviders.match("api.openai.com", "/v1/files", null));
    assertNull(LlmProviders.match("localhost:8080", "/api/chat", null));
    assertEquals("ollama", LlmProviders.match("localhost:11434", "/api/chat", null).provider());
  }

  @Test
  void gatewayCostHeaderIsUsedAsTheProviderCost() {
    LlmCall call = call("llm-gateway.internal:4000", "/v1/chat/completions", "{\"model\":\"gpt-4o\"}");
    call.onResponse(200, name -> switch (name) {
      case "content-type" -> "application/json";
      case "x-litellm-response-cost" -> "0.0042";
      default -> null;
    });
    feed(call, "{\"id\":\"c1\",\"model\":\"gpt-4o\",\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}");
    call.complete();
    Map<String, Object> wire = client.only();
    assertEquals("litellm", wire.get("provider"));
    assertEquals(0.0042, (Double) wire.get("provider_cost_usd"), 1e-12);
  }

  @Test
  void anAbortedStreamKeepsWhatItSawAndSaysSo() {
    LlmCall call = call("api.openai.com", "/v1/chat/completions", "{\"model\":\"gpt-4o\",\"stream\":true}");
    call.onResponse(200, name -> name.equals("content-type") ? "text/event-stream" : null);
    feed(call, "data: {\"id\":\"c2\",\"model\":\"gpt-4o\",\"choices\":[{\"delta\":{\"content\":\"abcdefgh\"}}]}\n\n");
    call.abort();
    Map<String, Object> wire = client.only();
    assertEquals("aborted", wire.get("finish_reason"));
    assertEquals(true, wire.get("usage_estimated"));
    assertEquals("c2", wire.get("response_id"));
    assertTrue(wire.containsKey("ttft_ms"));
  }

  @Test
  void aCloseAfterTheStreamEndedIsNotAnAbort() {
    LlmCall call = call("api.openai.com", "/v1/chat/completions", "{\"model\":\"gpt-4o\",\"stream\":true}");
    call.onResponse(200, name -> name.equals("content-type") ? "text/event-stream" : null);
    feed(call, "data: {\"id\":\"c3\",\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n");
    call.abort();
    assertEquals("stop", client.only().get("finish_reason"));
  }

  @Test
  void aCompleteJsonBodyClosedEarlyIsNotAnAbort() {
    // A JSON parser stops reading at the closing brace and the client closes the response.
    LlmCall call = call("api.openai.com", "/v1/embeddings", "{\"model\":\"text-embedding-3-small\"}");
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    feed(call, "{\"model\":\"text-embedding-3-small\",\"data\":[],\"usage\":{\"prompt_tokens\":8}}");
    call.abort();
    Map<String, Object> wire = client.only();
    assertFalse(wire.containsKey("finish_reason"));
    assertEquals(8L, ((Map<?, ?>) wire.get("usage")).get("input"));
  }

  @Test
  void aFailedRequestIsAnErrorNamedByItsType() {
    LlmCall call = call("api.anthropic.com", "/v1/messages", "{\"model\":\"claude-sonnet-4-5\"}");
    call.fail(new java.net.SocketTimeoutException("read timed out"));
    Map<String, Object> wire = client.only();
    assertEquals("error", wire.get("status"));
    assertEquals("SocketTimeoutException", wire.get("error_type"));
    assertEquals("claude-sonnet-4-5", wire.get("request_model"));
  }

  @Test
  void anUnnamedFailureIsMarkedClientSide() {
    // An anonymous exception class has no simple name: the fallback must read as a client-side
    // failure on the server (class-name-like), never as a provider's lower-case error code.
    LlmCall call = call("api.anthropic.com", "/v1/messages", "{\"model\":\"claude-sonnet-4-5\"}");
    call.fail(new RuntimeException("boom") {});
    Map<String, Object> wire = client.only();
    assertEquals("error", wire.get("status"));
    assertEquals("ClientError", wire.get("error_type"));
  }

  @Test
  void finishesExactlyOnce() {
    LlmCall call = call("api.openai.com", "/v1/chat/completions", "{\"model\":\"gpt-4o\"}");
    call.complete();
    call.abort();
    call.fail(new RuntimeException());
    call.notConsumed();
    assertEquals(1, client.wires().size());
  }

  @Test
  void parserErrorsNeverReachTheApp() {
    LlmCall call = call("api.openai.com", "/v1/chat/completions", "not json at all");
    assertDoesNotThrow(() -> call.onResponse(200, name -> {
      throw new IllegalStateException("broken header lookup");
    }));
    assertDoesNotThrow(() -> feed(call, "\u0000\u0001 garbage {{{"));
    assertDoesNotThrow(() -> call.feed(null, 0, 10));
    assertDoesNotThrow(call::complete);
    // Still a record (unpriced), never an exception.
    Map<String, Object> wire = client.only();
    assertEquals("unknown", wire.get("request_model"));
  }

  @Test
  void bedrockEventStreamIsDecoded() {
    LlmProviders.Target target = LlmProviders.match("bedrock-runtime.us-east-1.amazonaws.com",
        "/model/anthropic.claude-3-haiku/converse-stream", null);
    LlmCall call = LlmHttp.begin(target, name -> null, "{}".getBytes(StandardCharsets.UTF_8), null, "", "");
    call.onResponse(200, name -> switch (name) {
      case "content-type" -> "application/vnd.amazon.eventstream";
      case "x-amzn-requestid" -> "req-1";
      default -> null;
    });
    ByteArrayOutputStream stream = new ByteArrayOutputStream();
    stream.writeBytes(LlmTestSupport.eventMessage("contentBlockDelta", "{\"contentBlockIndex\":0,\"delta\":{\"text\":\"Hi\"}}"));
    stream.writeBytes(LlmTestSupport.eventMessage("messageStop", "{\"stopReason\":\"end_turn\"}"));
    stream.writeBytes(LlmTestSupport.eventMessage("metadata",
        "{\"usage\":{\"inputTokens\":11,\"outputTokens\":4,\"cacheReadInputTokens\":2},\"metrics\":{\"latencyMs\":5}}"));
    byte[] bytes = stream.toByteArray();
    // Split mid-frame, as the network would.
    call.feed(bytes, 0, 7);
    call.feed(bytes, 7, bytes.length - 7);
    call.complete();
    Map<String, Object> wire = client.only();
    assertEquals("bedrock", wire.get("provider"));
    assertEquals("anthropic.claude-3-haiku", wire.get("request_model"));
    assertEquals("end_turn", wire.get("finish_reason"));
    assertEquals("req-1", wire.get("response_id"));
    Map<?, ?> usage = (Map<?, ?>) wire.get("usage");
    assertEquals(11L, usage.get("input"));
    assertEquals(4L, usage.get("output"));
    assertEquals(2L, usage.get("cache_read"));
    assertEquals(false, wire.get("usage_estimated"));
  }

  @Test
  void bedrockInvokeModelReadsTokenCountHeaders() {
    LlmProviders.Target target = LlmProviders.match("bedrock-runtime.eu-west-1.amazonaws.com",
        "/model/meta.llama3-70b-instruct-v1%3A0/invoke", null);
    LlmCall call = LlmHttp.begin(target, name -> null, "{\"prompt\":\"x\"}".getBytes(StandardCharsets.UTF_8),
        null, "", "");
    call.onResponse(200, name -> switch (name) {
      case "content-type" -> "application/json";
      case "x-amzn-bedrock-input-token-count" -> "17";
      case "x-amzn-bedrock-output-token-count" -> "5";
      default -> null;
    });
    feed(call, "{\"generation\":\"hello\",\"stop_reason\":\"stop\"}");
    call.complete();
    Map<String, Object> wire = client.only();
    assertEquals("meta.llama3-70b-instruct-v1:0", wire.get("request_model"));
    Map<?, ?> usage = (Map<?, ?>) wire.get("usage");
    assertEquals(17L, usage.get("input"));
    assertEquals(5L, usage.get("output"));
  }
}
