package ai.apilens.llm;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLens;
import ai.apilens.ApiLensConsumer;
import ai.apilens.TraceContext;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Attribution leaks, error-type sanitising and the lean body parser. */
class LlmReviewFixesTest {
  private RecordingClient client;
  private long window;

  @BeforeEach
  void setUp() {
    client = new RecordingClient(Map.of());
    ApiLensLlm.instrument(client);
    window = LlmContext.carryWindowNanos;
  }

  @AfterEach
  void tearDown() {
    LlmContext.carryWindowNanos = window;
    ApiLensLlm.uninstrument();
  }

  private static LlmCall start(String host, String path, String request) {
    LlmProviders.Target target = LlmProviders.match(host, path, null);
    return LlmHttp.begin(target, name -> null, request.getBytes(StandardCharsets.UTF_8), null, "", "");
  }

  private static void makeCall() {
    LlmCall call = start("api.openai.com", "/v1/chat/completions", "{\"model\":\"gpt-4o\"}");
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    byte[] body = "{\"id\":\"c\",\"model\":\"gpt-4o\",\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}"
        .getBytes(StandardCharsets.UTF_8);
    call.feed(body, 0, body.length);
    call.complete();
  }

  // ---- 4: no thread-local leak from setConversation/setAgent -----------------------

  @Test
  void conversationAndAgentOutsideARequestOrJobDoNotStickToTheThread() {
    ApiLens.setConversation("chat-leak");
    ApiLens.setAgent("leaky-bot");
    makeCall();
    Map<String, Object> wire = client.only();
    assertFalse(wire.containsKey("conversation_id"), wire.toString());
    assertFalse(wire.containsKey("agent_name"), wire.toString());
  }

  @Test
  void conversationInsideAJobLastsUntilTheJobEnds() {
    try (LlmContext.Scope ignored = ApiLens.job("digest")) {
      ApiLens.setConversation("chat-1");
      makeCall();
    }
    assertEquals("chat-1", client.only().get("conversation_id"));
    client.clear();
    makeCall();
    assertFalse(client.only().containsKey("conversation_id"));
  }

  // ---- 5b/5c: executor carry window and restore -----------------------------------

  @Test
  void aTaskRunLongAfterItsRequestEndedNoLongerCarriesIt() throws Exception {
    LlmContext.carryWindowNanos = TimeUnit.MILLISECONDS.toNanos(20);
    TraceContext trace = TraceContext.begin("");
    LlmContext.beginRequest(trace);
    Runnable task;
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      task = ApiLensExecutors.wrap((Runnable) LlmReviewFixesTest::makeCall);
    }
    LlmContext.stampRequest(client, trace, "GET", "/schedule", "", "", ApiLensConsumer.of("acme"));
    LlmContext.endRequest(trace);
    Thread.sleep(60);
    // A periodic task scheduled from the request runs again, past the window.
    task.run();
    assertEquals("none", client.only().get("attribution"));
  }

  @Test
  void aJobLeftOpenByATaskDoesNotStickToThePoolThread() throws Exception {
    ExecutorService pool = ApiLensExecutors.wrap(Executors.newSingleThreadExecutor());
    try {
      pool.submit(() -> {
        ApiLens.job("forgot-to-close"); // no try-with-resources
      }).get(5, TimeUnit.SECONDS);
      pool.submit(LlmReviewFixesTest::makeCall).get(5, TimeUnit.SECONDS);
      assertEquals("none", client.only().get("attribution"));
    } finally {
      pool.shutdownNow();
    }
  }

  // ---- 8: one sanitizer for every error type --------------------------------------

  @Test
  void streamErrorsCarryCodesNeverFreeText() {
    LlmCall call = start("api.anthropic.com", "/v1/messages", "{\"model\":\"claude-haiku-4-5\",\"stream\":true}");
    call.onResponse(200, name -> name.equals("content-type") ? "text/event-stream" : null);
    byte[] events = ("event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"Your prompt 'secret text' was rejected\"}}\n\n")
        .getBytes(StandardCharsets.UTF_8);
    call.feed(events, 0, events.length);
    call.complete();
    assertEquals("stream_error", client.only().get("error_type"));
  }

  @Test
  void openAiStreamErrorCodesAreChecked() {
    LlmCall call = start("api.openai.com", "/v1/responses", "{\"model\":\"gpt-4.1\",\"stream\":true}");
    call.onResponse(200, name -> name.equals("content-type") ? "text/event-stream" : null);
    byte[] events = ("data: {\"type\":\"error\",\"code\":\"" + "x".repeat(300) + "\"}\n\n").getBytes(StandardCharsets.UTF_8);
    call.feed(events, 0, events.length);
    call.complete();
    assertEquals("stream_error", client.only().get("error_type"));
  }

  @Test
  void awsErrorHeaderIsCutToItsCodeOrDropped() {
    assertEquals("ThrottlingException",
        LlmProviders.errorCode("ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/", ""));
    assertEquals("ValidationException", LlmProviders.errorCode("com.amazon.coral#ValidationException", ""));
    assertEquals("", LlmProviders.errorCode("Malformed input: the prompt said hello", ""));
    LlmCall call = start("bedrock-runtime.us-east-1.amazonaws.com", "/model/m/invoke", "{}");
    call.onResponse(400, name -> name.equals("x-amzn-errortype") ? "bad thing happened with your prompt" : null);
    call.complete();
    assertEquals("http_400", client.only().get("error_type"));
  }

  // ---- 11: the lean parser ----------------------------------------------------------

  @Test
  void largeEmbeddingBodiesAreReadWithoutTheirVectors() throws Exception {
    StringBuilder body = new StringBuilder("{\"object\":\"list\",\"model\":\"text-embedding-3-large\",\"data\":[");
    for (int i = 0; i < 200; i++) {
      body.append(i == 0 ? "" : ",").append("{\"object\":\"embedding\",\"index\":").append(i).append(",\"embedding\":[");
      for (int j = 0; j < 3072; j++) {
        body.append(j == 0 ? "" : ",").append("0.0123456789");
      }
      body.append("]}");
    }
    body.append("],\"usage\":{\"prompt_tokens\":4000,\"total_tokens\":4000}}");
    byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
    var tree = LlmProviders.readLean(bytes, 0, bytes.length);
    assertTrue(tree.path("data").path(0).path("embedding").isNull());
    LlmCall call = start("api.openai.com", "/v1/embeddings", "{\"model\":\"text-embedding-3-large\"}");
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    call.feed(bytes, 0, bytes.length);
    call.complete();
    assertEquals(4000L, ((Map<?, ?>) client.only().get("usage")).get("input"));
  }

  @Test
  void aTruncatedBodyIsNotParsed() throws Exception {
    byte[] bytes = "{\"model\":\"x\",\"usage\":{\"prompt_tokens\":3".getBytes(StandardCharsets.UTF_8);
    boolean threw = false;
    try {
      LlmProviders.readLean(bytes, 0, bytes.length);
    } catch (java.io.IOException expected) {
      threw = true;
    }
    assertTrue(threw);
  }
}
