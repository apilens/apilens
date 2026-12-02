package ai.apilens.aws;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmGoldenCasesTest;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;
import org.reactivestreams.Publisher;
import org.reactivestreams.Subscriber;
import org.reactivestreams.Subscription;
import software.amazon.awssdk.core.RequestOverrideConfiguration;
import software.amazon.awssdk.core.SdkField;
import software.amazon.awssdk.core.SdkRequest;
import software.amazon.awssdk.core.SdkResponse;
import software.amazon.awssdk.core.interceptor.Context;
import software.amazon.awssdk.core.interceptor.ExecutionAttributes;
import software.amazon.awssdk.core.interceptor.InterceptorContext;
import software.amazon.awssdk.http.SdkHttpMethod;
import software.amazon.awssdk.http.SdkHttpRequest;
import software.amazon.awssdk.http.SdkHttpResponse;

/**
 * The shared Bedrock golden cases ({@code bedrock_cases} in {@code test/fixtures/llm/cases.json},
 * read from the repository) through the path the Java SDK uses for Bedrock: the AWS SDK execution
 * interceptor, driven with the SDK's own interceptor-context objects in the order the SDK calls
 * it. A JSON body goes through the sync response stream; an event stream through the async
 * response publisher (ConverseStream is async-only in the AWS SDK for Java 2.x).
 */
class BedrockGoldenCasesTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Path CASES = Path.of("..", "..", "test", "fixtures", "llm", "cases.json");

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
  }

  @TestFactory
  Stream<DynamicTest> everyBedrockGoldenCase() throws IOException {
    JsonNode cases = JSON.readTree(Files.readAllBytes(CASES)).path("bedrock_cases");
    assumeTrue(cases.isArray() && cases.size() > 0, "cases.json has no bedrock_cases yet");
    List<DynamicTest> tests = new ArrayList<>();
    for (JsonNode c : cases) {
      tests.add(DynamicTest.dynamicTest(c.path("name").asText(), () -> run(c)));
    }
    return tests.stream();
  }

  private static void run(JsonNode c) throws Exception {
    RecordingClient client = new RecordingClient(Map.of());
    ApiLensLlm.instrument(client);
    ApiLensBedrockInterceptor interceptor = new ApiLensBedrockInterceptor();
    ExecutionAttributes attributes = new ExecutionAttributes();
    byte[] request = JSON.writeValueAsBytes(c.path("request"));
    InterceptorContext context = InterceptorContext.builder()
        .request(new Request())
        .httpRequest(SdkHttpRequest.builder().protocol("https").host(c.path("host").asText())
            .encodedPath(c.path("path").asText()).method(SdkHttpMethod.POST)
            .putHeader("Content-Type", "application/json")
            .putHeader("Content-Length", String.valueOf(request.length))
            .putHeader("amz-sdk-request", "attempt=1; max=4")
            .build())
        .build();
    interceptor.beforeExecution(context, attributes);
    interceptor.beforeTransmission(context, attributes);

    SdkHttpResponse.Builder response = SdkHttpResponse.builder().statusCode(c.path("status").asInt())
        .putHeader("Content-Type", c.path("content_type").asText());
    c.path("response_headers").fields().forEachRemaining(h -> response.putHeader(h.getKey(), h.getValue().asText()));
    int status = c.path("status").asInt();

    if (c.has("eventstream")) {
      byte[] stream = eventStream(c.path("eventstream"));
      boolean abort = c.path("abort").asBoolean(false);
      InterceptorContext responded = context.toBuilder().httpResponse(response.build())
          .responsePublisher(publisher(stream)).build();
      Publisher<ByteBuffer> observed = interceptor.modifyAsyncHttpResponseContent(responded, attributes).orElseThrow();
      byte[] read = consume(observed, abort, stream.length);
      assertArrayEquals(stream, read, "the SDK reads the stream unchanged");
      if (!abort) {
        interceptor.afterExecution(responded, attributes);
      }
    } else {
      byte[] body = JSON.writeValueAsBytes(c.path("body"));
      InterceptorContext responded = context.toBuilder().httpResponse(response.build())
          .responseBody(new ByteArrayInputStream(body)).build();
      try (InputStream in = interceptor.modifyHttpResponseContent(responded, attributes).orElseThrow()) {
        assertArrayEquals(body, in.readAllBytes(), "the SDK reads the body unchanged");
      }
      if (status >= 400) {
        interceptor.onExecutionFailure(failed(responded), attributes);
      } else {
        interceptor.afterExecution(responded, attributes);
      }
    }
    LlmGoldenCasesTest.check(c.path("expect"), client.only());
  }

  /** The case's frames in AWS event-stream encoding (string headers; CRCs left zero, as the reader ignores them). */
  static byte[] eventStream(JsonNode frames) throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    for (JsonNode frame : frames) {
      ByteArrayOutputStream headers = new ByteArrayOutputStream();
      var fields = frame.path("headers").fields();
      while (fields.hasNext()) {
        var header = fields.next();
        byte[] name = header.getKey().getBytes(StandardCharsets.UTF_8);
        byte[] value = header.getValue().asText().getBytes(StandardCharsets.UTF_8);
        headers.write(name.length);
        headers.writeBytes(name);
        headers.write(7);
        headers.write(value.length >> 8);
        headers.write(value.length & 0xff);
        headers.writeBytes(value);
      }
      byte[] h = headers.toByteArray();
      byte[] p = JSON.writeValueAsBytes(frame.path("payload"));
      int total = 12 + h.length + p.length + 4;
      out.writeBytes(ByteBuffer.allocate(total).putInt(total).putInt(h.length).putInt(0).put(h).put(p).putInt(0)
          .array());
    }
    return out.toByteArray();
  }

  /** The body as the HTTP client delivers it: in small buffers, split mid-frame. */
  private static Publisher<ByteBuffer> publisher(byte[] bytes) {
    return subscriber -> subscriber.onSubscribe(new Subscription() {
      private int at;
      private boolean cancelled;

      @Override
      public void request(long n) {
        for (long i = 0; i < n && !cancelled; i++) {
          if (at >= bytes.length) {
            cancelled = true;
            subscriber.onComplete();
            return;
          }
          int size = Math.min(7, bytes.length - at);
          int from = at;
          at += size; // before onNext: the subscriber requests more from inside it
          subscriber.onNext(ByteBuffer.wrap(bytes, from, size));
        }
      }

      @Override
      public void cancel() {
        cancelled = true;
      }
    });
  }

  /**
   * Reads every buffer. With {@code abort} the reader cancels as soon as it has all {@code total}
   * bytes, before the publisher signals the end: the app stopped reading.
   */
  private static byte[] consume(Publisher<ByteBuffer> publisher, boolean abort, int total) {
    ByteArrayOutputStream read = new ByteArrayOutputStream();
    publisher.subscribe(new Subscriber<>() {
      private Subscription subscription;

      @Override
      public void onSubscribe(Subscription s) {
        subscription = s;
        s.request(1);
      }

      @Override
      public void onNext(ByteBuffer buffer) {
        byte[] chunk = new byte[buffer.remaining()];
        buffer.get(chunk);
        read.writeBytes(chunk);
        if (abort && read.size() >= total) {
          subscription.cancel();
        } else {
          subscription.request(1);
        }
      }

      @Override
      public void onError(Throwable t) {}

      @Override
      public void onComplete() {}
    });
    return read.toByteArray();
  }

  private static Context.FailedExecution failed(InterceptorContext responded) {
    return new Context.FailedExecution() {
      @Override
      public Throwable exception() {
        return new IllegalStateException("service error");
      }

      @Override
      public SdkRequest request() {
        return responded.request();
      }

      @Override
      public Optional<SdkHttpRequest> httpRequest() {
        return Optional.of(responded.httpRequest());
      }

      @Override
      public Optional<SdkHttpResponse> httpResponse() {
        return Optional.of(responded.httpResponse());
      }

      @Override
      public Optional<SdkResponse> response() {
        return Optional.empty();
      }
    };
  }

  private static final class Request extends SdkRequest {
    @Override
    public Optional<? extends RequestOverrideConfiguration> overrideConfiguration() {
      return Optional.empty();
    }

    @Override
    public Builder toBuilder() {
      throw new UnsupportedOperationException();
    }

    @Override
    public List<SdkField<?>> sdkFields() {
      return List.of();
    }
  }
}
