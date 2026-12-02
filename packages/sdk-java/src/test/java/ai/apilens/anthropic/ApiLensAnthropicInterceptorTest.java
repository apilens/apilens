package ai.apilens.anthropic;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import com.anthropic.core.RequestOptions;
import com.anthropic.core.http.Headers;
import com.anthropic.core.http.HttpClient;
import com.anthropic.core.http.HttpMethod;
import com.anthropic.core.http.HttpRequest;
import com.anthropic.core.http.HttpRequestBody;
import com.anthropic.core.http.HttpResponse;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** The Anthropic Java SDK's interceptor, around a stand-in transport (no network). */
class ApiLensAnthropicInterceptorTest {
  private static final String STREAM = String.join("\n\n",
      "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_J\",\"model\":\"claude-haiku-4-5-20251001\",\"usage\":{\"input_tokens\":25,\"cache_read_input_tokens\":10,\"output_tokens\":1}}}",
      "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}",
      "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":15}}",
      "event: message_stop\ndata: {\"type\":\"message_stop\"}") + "\n\n";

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

  @Test
  void aStreamedMessageIsRecordedAndTheSdkReadsTheSameBytes() throws Exception {
    HttpClient transport = new ApiLensAnthropicInterceptor().intercept(new Canned(200, "text/event-stream", STREAM));
    HttpResponse response = transport.execute(request("https://api.anthropic.com"), null);
    byte[] read;
    try (InputStream body = response.body()) {
      read = body.readAllBytes();
    }
    response.close();
    assertArrayEquals(STREAM.getBytes(StandardCharsets.UTF_8), read);
    Map<String, Object> wire = client.only();
    assertEquals("anthropic", wire.get("provider"));
    assertEquals("claude-haiku-4-5", wire.get("request_model"));
    assertEquals("msg_J", wire.get("response_id"));
    assertEquals("end_turn", wire.get("finish_reason"));
    assertEquals(2, wire.get("attempt"));
    Map<?, ?> usage = (Map<?, ?>) wire.get("usage");
    assertEquals(25L, usage.get("input"));
    assertEquals(10L, usage.get("cache_read"));
    assertEquals(15L, usage.get("output"));
  }

  @Test
  void asyncCallsAreRecordedToo() throws Exception {
    String body = "{\"id\":\"msg_A\",\"model\":\"claude-sonnet-4-5\",\"stop_reason\":\"end_turn\","
        + "\"usage\":{\"input_tokens\":3,\"output_tokens\":2}}";
    HttpClient transport = new ApiLensAnthropicInterceptor().intercept(new Canned(200, "application/json", body));
    HttpResponse response = transport.executeAsync(request("https://api.anthropic.com"), null).get();
    try (InputStream in = response.body()) {
      assertEquals(body, new String(in.readAllBytes(), StandardCharsets.UTF_8));
    }
    assertEquals("msg_A", client.only().get("response_id"));
  }

  @Test
  void otherHostsAreLeftAlone() {
    Canned canned = new Canned(200, "application/json", "{}");
    HttpClient transport = new ApiLensAnthropicInterceptor().intercept(canned);
    assertSame(canned.response, transport.execute(request("https://example.com"), null));
    assertTrue(client.wires().isEmpty());
  }

  @Test
  void aBodyOfUnknownLengthIsNeverWrittenTwice() {
    int[] writes = {0};
    HttpRequest request = HttpRequest.builder()
        .method(HttpMethod.POST)
        .baseUrl("https://api.anthropic.com")
        .addPathSegments("v1", "messages")
        .body(new HttpRequestBody() {
          @Override
          public void writeTo(OutputStream out) {
            writes[0]++;
          }

          @Override
          public String contentType() {
            return "application/json";
          }

          @Override
          public long contentLength() {
            return -1;
          }

          @Override
          public boolean repeatable() {
            return true;
          }

          @Override
          public void close() {}
        })
        .build();
    String body = "{\"id\":\"msg_U\",\"model\":\"claude-sonnet-4-5\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}";
    HttpClient transport = new ApiLensAnthropicInterceptor().intercept(new Canned(200, "application/json", body));
    HttpResponse response = transport.execute(request, null);
    try {
      response.body().readAllBytes();
    } catch (IOException ex) {
      throw new UncheckedIOException(ex);
    }
    assertEquals(0, writes[0]);
    assertEquals("msg_U", client.only().get("response_id"));
  }

  private static HttpRequest request(String baseUrl) {
    byte[] json = "{\"model\":\"claude-haiku-4-5\",\"stream\":true,\"max_tokens\":10}".getBytes(StandardCharsets.UTF_8);
    return HttpRequest.builder()
        .method(HttpMethod.POST)
        .baseUrl(baseUrl)
        .addPathSegments("v1", "messages")
        .putHeader("x-stainless-retry-count", "1")
        .body(new HttpRequestBody() {
          @Override
          public void writeTo(OutputStream out) {
            try {
              out.write(json);
            } catch (IOException ex) {
              throw new UncheckedIOException(ex);
            }
          }

          @Override
          public String contentType() {
            return "application/json";
          }

          @Override
          public long contentLength() {
            return json.length;
          }

          @Override
          public boolean repeatable() {
            return true;
          }

          @Override
          public void close() {}
        })
        .build();
  }

  /** A transport answering every request with one canned response. */
  private static final class Canned implements HttpClient {
    final HttpResponse response;

    Canned(int status, String contentType, String body) {
      Headers headers = Headers.builder().put("content-type", contentType).build();
      byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
      this.response = new HttpResponse() {
        private final InputStream in = new ByteArrayInputStream(bytes);

        @Override
        public int statusCode() {
          return status;
        }

        @Override
        public Headers headers() {
          return headers;
        }

        @Override
        public InputStream body() {
          return in;
        }

        @Override
        public void close() {}
      };
    }

    @Override
    public HttpResponse execute(HttpRequest request, RequestOptions options) {
      return response;
    }

    @Override
    public CompletableFuture<HttpResponse> executeAsync(HttpRequest request, RequestOptions options) {
      return CompletableFuture.completedFuture(response);
    }

    @Override
    public void close() {}
  }
}
