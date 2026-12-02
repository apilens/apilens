package ai.apilens.http;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmTestSupport;
import ai.apilens.llm.LlmTestSupport.ProviderServer;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import ai.apilens.llm.LlmTestSupport.Reply;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.buffer.DataBuffer;
import org.springframework.core.io.buffer.DataBufferUtils;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.reactive.function.client.WebClient;

/**
 * LLM capture on every instrumented HTTP client, against a local stand-in provider (no network,
 * no real provider): the record is right, the bytes the app reads are unchanged, an early close is
 * an abort, and a host that is not an LLM provider is left alone.
 */
class LlmHttpCaptureTest {
  private static final String CHAT_REQUEST = "{\"model\":\"gpt-4o\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}";
  private static final String STREAM_REQUEST = "{\"model\":\"gpt-4o\",\"stream\":true,\"messages\":[]}";
  private static final String CHAT_RESPONSE = "{\"id\":\"chatcmpl-1\",\"model\":\"gpt-4o-2024-08-06\","
      + "\"choices\":[{\"finish_reason\":\"stop\",\"message\":{\"content\":\"ok\"}}],"
      + "\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":3,\"prompt_tokens_details\":{\"cached_tokens\":2}}}";
  private static final Reply STREAM = Reply.sse(
      "data: {\"id\":\"chatcmpl-S\",\"model\":\"gpt-4o-2024-08-06\",\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}",
      "data: {\"id\":\"chatcmpl-S\",\"model\":\"gpt-4o-2024-08-06\",\"choices\":[{\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}]}",
      "data: {\"id\":\"chatcmpl-S\",\"choices\":[],\"usage\":{\"prompt_tokens\":20,\"completion_tokens\":5}}",
      "data: [DONE]");

  private ProviderServer provider;
  private RecordingClient client;
  private ApiLensHttpTracing tracing;

  @BeforeEach
  void setUp() throws Exception {
    provider = ProviderServer.start();
    client = LlmTestSupport.instrumented(provider.port());
    tracing = ApiLensHttpTracing.of(client);
  }

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
    provider.close();
  }

  private String chatUrl() {
    return provider.url("/v1/chat/completions");
  }

  /** A URL to the same server under a host name that is not an LLM provider. */
  private String otherHostUrl() {
    return "http://localhost:" + provider.port() + "/v1/chat/completions";
  }

  private void assertChatRecord(Map<String, Object> wire) {
    assertEquals("openai", wire.get("provider"));
    assertEquals("gpt-4o", wire.get("request_model"));
    assertEquals("gpt-4o-2024-08-06", wire.get("response_model"));
    assertEquals("chatcmpl-1", wire.get("response_id"));
    assertEquals("stop", wire.get("finish_reason"));
    Map<?, ?> usage = (Map<?, ?>) wire.get("usage");
    assertEquals(10L, usage.get("input"));
    assertEquals(2L, usage.get("cache_read"));
    assertEquals(3L, usage.get("output"));
    assertEquals(false, wire.get("streaming"));
    assertEquals("none", wire.get("attribution"));
  }

  private void assertStreamRecord(Map<String, Object> wire) {
    assertEquals("chatcmpl-S", wire.get("response_id"));
    assertEquals("stop", wire.get("finish_reason"));
    assertEquals(true, wire.get("streaming"));
    assertEquals(false, wire.get("usage_estimated"));
    assertTrue(wire.containsKey("ttft_ms"));
    assertEquals(20L, ((Map<?, ?>) wire.get("usage")).get("input"));
    assertEquals(5L, ((Map<?, ?>) wire.get("usage")).get("output"));
  }

  // ---- java.net.http.HttpClient --------------------------------------------

  @Test
  void javaHttpClientJson() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    HttpClient http = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    HttpResponse<String> response = http.send(post(chatUrl(), CHAT_REQUEST), HttpResponse.BodyHandlers.ofString());
    assertEquals(CHAT_RESPONSE, response.body());
    assertChatRecord(client.only());
    // The request reached the provider as sent.
    assertEquals(CHAT_REQUEST, provider.requestBodies().get(0));
  }

  @Test
  void javaHttpClientAsyncJson() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    HttpClient http = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    String body = http.sendAsync(post(chatUrl(), CHAT_REQUEST), HttpResponse.BodyHandlers.ofString())
        .get().body();
    assertEquals(CHAT_RESPONSE, body);
    LlmTestSupport.awaitCalls(client, 1);
    assertChatRecord(client.only());
  }

  @Test
  void javaHttpClientStreamIsObservedWithoutChangingTheBytes() throws Exception {
    provider.reply(STREAM);
    HttpClient http = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    HttpResponse<InputStream> response =
        http.send(post(chatUrl(), STREAM_REQUEST), HttpResponse.BodyHandlers.ofInputStream());
    byte[] read;
    try (InputStream in = response.body()) {
      read = in.readAllBytes();
    }
    assertArrayEquals(STREAM.bytes(), read);
    LlmTestSupport.awaitCalls(client, 1);
    assertStreamRecord(client.only());
  }

  @Test
  void javaHttpClientStreamClosedEarlyIsAnAbort() throws Exception {
    provider.reply(slowStream());
    HttpClient http = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    HttpResponse<InputStream> response =
        http.send(post(chatUrl(), STREAM_REQUEST), HttpResponse.BodyHandlers.ofInputStream());
    try (InputStream in = response.body()) {
      in.read(new byte[16]);
    }
    LlmTestSupport.awaitCalls(client, 1);
    assertEquals("aborted", client.only().get("finish_reason"));
  }

  @Test
  void javaHttpClientLeavesOtherHostsAlone() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    HttpClient http = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    http.send(post(otherHostUrl(), CHAT_REQUEST), HttpResponse.BodyHandlers.ofString());
    assertTrue(client.wires().isEmpty());
  }

  // ---- RestTemplate / RestClient ---------------------------------------------

  @Test
  void restTemplateJson() {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    RestTemplate rest = new RestTemplate();
    rest.getInterceptors().add(new ApiLensClientHttpRequestInterceptor(tracing));
    String body = rest.postForObject(chatUrl(), jsonEntity(CHAT_REQUEST), String.class);
    assertEquals(CHAT_RESPONSE, body);
    assertChatRecord(client.only());
  }

  @Test
  void restClientStreamIsObservedWithoutChangingTheBytes() {
    provider.reply(STREAM);
    RestClient rest = RestClient.builder().requestInterceptor(new ApiLensClientHttpRequestInterceptor(tracing)).build();
    byte[] read = rest.post().uri(chatUrl()).contentType(org.springframework.http.MediaType.APPLICATION_JSON)
        .body(STREAM_REQUEST)
        .exchange((request, response) -> response.getBody().readAllBytes());
    assertArrayEquals(STREAM.bytes(), read);
    assertStreamRecord(client.only());
  }

  @Test
  void restClientStreamClosedEarlyIsAnAbort() {
    provider.reply(slowStream());
    RestClient rest = RestClient.builder().requestInterceptor(new ApiLensClientHttpRequestInterceptor(tracing)).build();
    rest.post().uri(chatUrl()).body(STREAM_REQUEST)
        .exchange((request, response) -> response.getBody().read(new byte[16]));
    assertEquals("aborted", client.only().get("finish_reason"));
  }

  @Test
  void restClientErrorIsRecordedWithTheProvidersErrorType() {
    provider.reply(Reply.json(429, "{\"error\":{\"message\":\"slow down\",\"type\":\"requests\",\"code\":\"rate_limit_exceeded\"}}"));
    RestClient rest = RestClient.builder().requestInterceptor(new ApiLensClientHttpRequestInterceptor(tracing)).build();
    try {
      rest.post().uri(chatUrl()).body(CHAT_REQUEST).retrieve().body(String.class);
    } catch (org.springframework.web.client.HttpClientErrorException expected) {
      // the app sees the provider's 429 as before
    }
    Map<String, Object> wire = client.only();
    assertEquals("error", wire.get("status"));
    assertEquals("requests", wire.get("error_type"));
  }

  @Test
  void restClientOverAWrappedJavaHttpClientRecordsTheCallOnce() {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    HttpClient http = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    RestClient rest = RestClient.builder()
        .requestFactory(new JdkClientHttpRequestFactory(http))
        .requestInterceptor(new ApiLensClientHttpRequestInterceptor(tracing))
        .build();
    rest.post().uri(chatUrl()).body(CHAT_REQUEST).retrieve().body(String.class);
    assertEquals(1, client.wires().size());
  }

  @Test
  void restTemplateLeavesOtherHostsAlone() {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    RestTemplate rest = new RestTemplate();
    rest.getInterceptors().add(new ApiLensClientHttpRequestInterceptor(tracing));
    assertEquals(CHAT_RESPONSE, rest.postForObject(otherHostUrl(), jsonEntity(CHAT_REQUEST), String.class));
    assertTrue(client.wires().isEmpty());
  }

  // ---- WebClient ----------------------------------------------------------------

  @Test
  void webClientJsonReadsTheModelFromTheWrittenBody() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    WebClient web = WebClient.builder().filter(new ApiLensExchangeFilterFunction(tracing)).build();
    String body = web.post().uri(chatUrl()).contentType(org.springframework.http.MediaType.APPLICATION_JSON)
        .bodyValue(CHAT_REQUEST).retrieve().bodyToMono(String.class).block(Duration.ofSeconds(5));
    assertEquals(CHAT_RESPONSE, body);
    LlmTestSupport.awaitCalls(client, 1);
    assertChatRecord(client.only());
    assertEquals(CHAT_REQUEST, provider.requestBodies().get(0));
  }

  @Test
  void webClientStreamIsObservedWithoutChangingTheBytes() throws Exception {
    provider.reply(STREAM);
    WebClient web = WebClient.builder().filter(new ApiLensExchangeFilterFunction(tracing)).build();
    List<DataBuffer> buffers = web.post().uri(chatUrl()).bodyValue(STREAM_REQUEST).retrieve()
        .bodyToFlux(DataBuffer.class).collectList().block(Duration.ofSeconds(5));
    ByteArrayOutputStream read = new ByteArrayOutputStream();
    for (DataBuffer buffer : buffers) {
      byte[] bytes = new byte[buffer.readableByteCount()];
      buffer.read(bytes);
      read.writeBytes(bytes);
      DataBufferUtils.release(buffer);
    }
    assertArrayEquals(STREAM.bytes(), read.toByteArray());
    LlmTestSupport.awaitCalls(client, 1);
    assertStreamRecord(client.only());
  }

  @Test
  void webClientStreamCancelledEarlyIsAnAbort() throws Exception {
    provider.reply(slowStream());
    WebClient web = WebClient.builder().filter(new ApiLensExchangeFilterFunction(tracing)).build();
    web.post().uri(chatUrl()).bodyValue(STREAM_REQUEST).retrieve().bodyToFlux(String.class)
        .take(1).blockLast(Duration.ofSeconds(5));
    LlmTestSupport.awaitCalls(client, 1);
    assertEquals("aborted", client.only().get("finish_reason"));
  }

  @Test
  void webClientLeavesOtherHostsAlone() {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    WebClient web = WebClient.builder().filter(new ApiLensExchangeFilterFunction(tracing)).build();
    web.post().uri(otherHostUrl()).bodyValue(CHAT_REQUEST).retrieve().bodyToMono(String.class)
        .block(Duration.ofSeconds(5));
    assertTrue(client.wires().isEmpty());
  }

  // ---- OkHttp ----------------------------------------------------------------------

  @Test
  void okHttpJson() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor(tracing)).build();
    try (Response response = ok.newCall(okPost(chatUrl(), CHAT_REQUEST)).execute()) {
      assertEquals(CHAT_RESPONSE, response.body().string());
    }
    assertChatRecord(client.only());
    assertEquals(CHAT_REQUEST, provider.requestBodies().get(0));
  }

  @Test
  void okHttpStreamIsObservedWithoutChangingTheBytes() throws Exception {
    provider.reply(STREAM);
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor()).build();
    byte[] read;
    try (Response response = ok.newCall(okPost(chatUrl(), STREAM_REQUEST)).execute()) {
      read = response.body().byteStream().readAllBytes();
    }
    assertArrayEquals(STREAM.bytes(), read);
    assertStreamRecord(client.only());
  }

  @Test
  void okHttpStreamClosedEarlyIsAnAbort() throws Exception {
    provider.reply(slowStream());
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor(tracing)).build();
    try (Response response = ok.newCall(okPost(chatUrl(), STREAM_REQUEST)).execute()) {
      response.body().byteStream().read(new byte[16]);
    }
    assertEquals("aborted", client.only().get("finish_reason"));
  }

  @Test
  void okHttpLeavesOtherHostsUntouched() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor(tracing)).build();
    try (Response response = ok.newCall(okPost(otherHostUrl(), CHAT_REQUEST)).execute()) {
      // Not wrapped: the app gets OkHttp's own body.
      assertNotEquals("ObservedBody", response.body().getClass().getSimpleName());
      assertEquals(CHAT_RESPONSE, response.body().string());
    }
    assertTrue(client.wires().isEmpty());
  }

  @Test
  void captureOffLeavesProvidersAlone() throws Exception {
    ApiLensLlm.uninstrument();
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor(tracing)).build();
    try (Response response = ok.newCall(okPost(chatUrl(), CHAT_REQUEST)).execute()) {
      assertNotEquals("ObservedBody", response.body().getClass().getSimpleName());
    }
    assertTrue(client.wires().isEmpty());
  }

  @Test
  void okHttpStreamingRequestBodyReachesTheProviderIntact() throws Exception {
    // A body that streams from an InputStream and does not say it is one-shot: writing it twice
    // would send the provider an empty body.
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor(tracing)).build();
    for (long declared : new long[] {CHAT_REQUEST.length(), -1}) {
      provider.requestBodies().clear();
      client.clear();
      java.io.InputStream source = new java.io.ByteArrayInputStream(CHAT_REQUEST.getBytes(java.nio.charset.StandardCharsets.UTF_8));
      RequestBody streaming = new RequestBody() {
        @Override
        public MediaType contentType() {
          return MediaType.get("application/json");
        }

        @Override
        public long contentLength() {
          return declared;
        }

        @Override
        public void writeTo(okio.BufferedSink sink) throws java.io.IOException {
          sink.writeAll(okio.Okio.source(source));
        }
      };
      Request request = new Request.Builder().url(chatUrl()).post(streaming).build();
      try (Response response = ok.newCall(request).execute()) {
        response.body().string();
      }
      assertEquals(CHAT_REQUEST, provider.requestBodies().get(0), "length " + declared);
      assertEquals("gpt-4o", client.only().get("request_model"));
    }
  }

  @Test
  void okHttpRequestBodyThatClosesItsSinkStillWorksSyncAndEnqueued() throws Exception {
    // Jackson's writeValue(OutputStream) closes the stream it is given (AUTO_CLOSE_TARGET).
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor(tracing)).build();
    RequestBody closing = new RequestBody() {
      @Override
      public MediaType contentType() {
        return MediaType.get("application/json");
      }

      @Override
      public void writeTo(okio.BufferedSink sink) throws java.io.IOException {
        new com.fasterxml.jackson.databind.ObjectMapper().writeValue(sink.outputStream(),
            new com.fasterxml.jackson.databind.ObjectMapper().readTree(CHAT_REQUEST));
      }
    };
    try (Response response = ok.newCall(new Request.Builder().url(chatUrl()).post(closing).build()).execute()) {
      assertEquals(CHAT_RESPONSE, response.body().string());
    }
    assertEquals(CHAT_REQUEST, provider.requestBodies().get(0));
    assertEquals("gpt-4o", client.only().get("request_model"));

    client.clear();
    java.util.concurrent.CompletableFuture<String> enqueued = new java.util.concurrent.CompletableFuture<>();
    ok.newCall(new Request.Builder().url(chatUrl()).post(closing).build()).enqueue(new okhttp3.Callback() {
      @Override
      public void onFailure(okhttp3.Call call, java.io.IOException e) {
        enqueued.completeExceptionally(e);
      }

      @Override
      public void onResponse(okhttp3.Call call, Response response) throws java.io.IOException {
        try (response) {
          enqueued.complete(response.body().string());
        }
      }
    });
    assertEquals(CHAT_RESPONSE, enqueued.get(5, java.util.concurrent.TimeUnit.SECONDS));
    assertEquals(CHAT_REQUEST, provider.requestBodies().get(1));
    LlmTestSupport.awaitCalls(client, 1);
    assertEquals("gpt-4o", client.only().get("request_model"));
  }

  @Test
  void webClientOverAWrappedJavaHttpClientRecordsTheCallOnce() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    HttpClient http = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    WebClient web = WebClient.builder()
        .clientConnector(new org.springframework.http.client.reactive.JdkClientHttpConnector(http))
        .filter(new ApiLensExchangeFilterFunction(tracing))
        .build();
    web.post().uri(chatUrl()).contentType(org.springframework.http.MediaType.APPLICATION_JSON)
        .bodyValue(CHAT_REQUEST).retrieve().bodyToMono(String.class).block(Duration.ofSeconds(5));
    LlmTestSupport.awaitCalls(client, 2);
    assertEquals(1, client.wires().size(), client.wires().toString());
    assertChatRecord(client.only());
  }

  @Test
  void webClientKeepsASingleBufferBodyAsAMono() throws Exception {
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    WebClient web = WebClient.builder().filter(new ApiLensExchangeFilterFunction(tracing)).build();
    web.post().uri(chatUrl()).contentType(org.springframework.http.MediaType.APPLICATION_JSON)
        .bodyValue(CHAT_REQUEST).retrieve().bodyToMono(String.class).block(Duration.ofSeconds(5));
    // Reactor Netty sends a Mono body with Content-Length, a Flux one chunked.
    Map<String, List<String>> headers = provider.requestHeaders().get(0);
    assertEquals(List.of(String.valueOf(CHAT_REQUEST.length())), headers.get("Content-length"), headers.toString());
  }

  // ---- helpers ---------------------------------------------------------------------

  /** A stream long enough that an early close happens before its end. */
  private static Reply slowStream() {
    String[] events = new String[200];
    for (int i = 0; i < events.length; i++) {
      events[i] = "data: {\"id\":\"chatcmpl-A\",\"choices\":[{\"delta\":{\"content\":\"" + "x".repeat(200) + "\"}}]}";
    }
    return Reply.sse(events);
  }

  private static HttpRequest post(String url, String body) {
    return HttpRequest.newBuilder(URI.create(url))
        .header("Content-Type", "application/json")
        .POST(HttpRequest.BodyPublishers.ofString(body))
        .build();
  }

  private static Request okPost(String url, String body) {
    return new Request.Builder().url(url)
        .post(RequestBody.create(body, MediaType.get("application/json"))).build();
  }

  private static org.springframework.http.HttpEntity<String> jsonEntity(String body) {
    org.springframework.http.HttpHeaders headers = new org.springframework.http.HttpHeaders();
    headers.setContentType(org.springframework.http.MediaType.APPLICATION_JSON);
    return new org.springframework.http.HttpEntity<>(body, headers);
  }
}
