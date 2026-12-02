package ai.apilens.aws;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmTestSupport;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.reactivestreams.Publisher;
import org.reactivestreams.Subscriber;
import org.reactivestreams.Subscription;
import software.amazon.awssdk.core.RequestOverrideConfiguration;
import software.amazon.awssdk.core.SdkField;
import software.amazon.awssdk.core.SdkRequest;
import software.amazon.awssdk.core.interceptor.Context;
import software.amazon.awssdk.core.interceptor.ExecutionAttributes;
import software.amazon.awssdk.core.interceptor.InterceptorContext;
import software.amazon.awssdk.http.SdkHttpMethod;
import software.amazon.awssdk.http.SdkHttpRequest;
import software.amazon.awssdk.http.SdkHttpResponse;

/** The AWS SDK interceptor, driven the way the SDK drives it (no AWS call, no network). */
class ApiLensBedrockInterceptorTest {
  private RecordingClient client;
  private final ApiLensBedrockInterceptor interceptor = new ApiLensBedrockInterceptor();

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
  void theSdkFindsTheInterceptorOnTheClasspath() throws Exception {
    try (InputStream in = getClass().getClassLoader()
        .getResourceAsStream("software/amazon/awssdk/global/handlers/execution.interceptors")) {
      String names = new String(in.readAllBytes(), StandardCharsets.UTF_8);
      assertTrue(names.contains(ApiLensBedrockInterceptor.class.getName()));
    }
  }

  @Test
  void converseIsRecordedFromItsBody() throws Exception {
    ExecutionAttributes attributes = new ExecutionAttributes();
    InterceptorContext context = context("/model/anthropic.claude-3-5-sonnet-20240620-v1%3A0/converse");
    interceptor.beforeTransmission(context, attributes);
    byte[] body = ("{\"output\":{\"message\":{\"role\":\"assistant\",\"content\":[{\"text\":\"Hi\"},"
        + "{\"toolUse\":{\"toolUseId\":\"t1\",\"name\":\"get_weather\",\"input\":{}}}]}},\"stopReason\":\"tool_use\","
        + "\"usage\":{\"inputTokens\":30,\"outputTokens\":8,\"cacheReadInputTokens\":100,\"cacheWriteInputTokens\":5}}")
        .getBytes(StandardCharsets.UTF_8);
    InterceptorContext responded = context.toBuilder()
        .httpResponse(response(200, "application/json"))
        .responseBody(new ByteArrayInputStream(body))
        .build();
    InputStream read = interceptor.modifyHttpResponseContent(responded, attributes).orElseThrow();
    // The unmarshaller gets the same bytes.
    assertArrayEquals(body, read.readAllBytes());
    interceptor.afterExecution(responded, attributes);

    Map<String, Object> wire = client.only();
    assertEquals("bedrock", wire.get("provider"));
    assertEquals("anthropic.claude-3-5-sonnet-20240620-v1:0", wire.get("request_model"));
    assertEquals("tool_use", wire.get("finish_reason"));
    assertEquals(List.of("get_weather"), wire.get("tool_calls"));
    assertEquals("req-123", wire.get("response_id"));
    Map<?, ?> usage = (Map<?, ?>) wire.get("usage");
    assertEquals(30L, usage.get("input"));
    assertEquals(8L, usage.get("output"));
    assertEquals(100L, usage.get("cache_read"));
    assertEquals(5L, usage.get("cache_write_5m"));
  }

  @Test
  void converseStreamIsObservedOnTheAsyncPublisher() {
    ExecutionAttributes attributes = new ExecutionAttributes();
    InterceptorContext context = context("/model/amazon.nova-lite-v1%3A0/converse-stream");
    interceptor.beforeTransmission(context, attributes);
    ByteArrayOutputStream stream = new ByteArrayOutputStream();
    stream.writeBytes(LlmTestSupport.eventMessage("contentBlockDelta",
        "{\"contentBlockIndex\":0,\"delta\":{\"text\":\"Hello\"}}"));
    stream.writeBytes(LlmTestSupport.eventMessage("messageStop", "{\"stopReason\":\"end_turn\"}"));
    stream.writeBytes(LlmTestSupport.eventMessage("metadata",
        "{\"usage\":{\"inputTokens\":6,\"outputTokens\":2}}"));
    byte[] bytes = stream.toByteArray();
    Publisher<ByteBuffer> source = subscriber -> subscriber.onSubscribe(new Subscription() {
      private boolean sent;

      @Override
      public void request(long n) {
        if (!sent) {
          sent = true;
          subscriber.onNext(ByteBuffer.wrap(bytes, 0, 10));
          subscriber.onNext(ByteBuffer.wrap(bytes, 10, bytes.length - 10));
          subscriber.onComplete();
        }
      }

      @Override
      public void cancel() {}
    });
    InterceptorContext responded = context.toBuilder()
        .httpResponse(response(200, "application/vnd.amazon.eventstream"))
        .responsePublisher(source)
        .build();
    Publisher<ByteBuffer> observed = interceptor.modifyAsyncHttpResponseContent(responded, attributes).orElseThrow();
    // Not finished on afterExecution: a stream finishes with its publisher.
    interceptor.afterExecution(responded, attributes);
    assertTrue(client.wires().isEmpty());
    ByteArrayOutputStream seen = new ByteArrayOutputStream();
    observed.subscribe(new Subscriber<>() {
      @Override
      public void onSubscribe(Subscription s) {
        s.request(Long.MAX_VALUE);
      }

      @Override
      public void onNext(ByteBuffer buffer) {
        byte[] chunk = new byte[buffer.remaining()];
        buffer.get(chunk);
        seen.writeBytes(chunk);
      }

      @Override
      public void onError(Throwable t) {}

      @Override
      public void onComplete() {}
    });
    assertArrayEquals(bytes, seen.toByteArray());
    Map<String, Object> wire = client.only();
    assertEquals("amazon.nova-lite-v1:0", wire.get("request_model"));
    assertEquals(true, wire.get("streaming"));
    assertEquals("end_turn", wire.get("finish_reason"));
    assertEquals(6L, ((Map<?, ?>) wire.get("usage")).get("input"));
    assertTrue(wire.containsKey("ttft_ms"));
  }

  @Test
  void aThrottledCallIsAnErrorNamedByAws() {
    ExecutionAttributes attributes = new ExecutionAttributes();
    InterceptorContext context = context("/model/meta.llama3-8b-instruct-v1%3A0/invoke");
    interceptor.beforeTransmission(context, attributes);
    InterceptorContext responded = context.toBuilder()
        .httpResponse(SdkHttpResponse.builder().statusCode(429)
            .putHeader("Content-Type", "application/json")
            .putHeader("x-amzn-ErrorType", "ThrottlingException:http://internal.amazon.com/coral/")
            .build())
        .responseBody(new ByteArrayInputStream("{\"message\":\"Too many requests\"}".getBytes(StandardCharsets.UTF_8)))
        .build();
    interceptor.modifyHttpResponseContent(responded, attributes);
    interceptor.onExecutionFailure(new Context.FailedExecution() {
      @Override
      public Throwable exception() {
        return new IllegalStateException("ThrottlingException");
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
      public Optional<software.amazon.awssdk.core.SdkResponse> response() {
        return Optional.empty();
      }
    }, attributes);
    Map<String, Object> wire = client.only();
    assertEquals("error", wire.get("status"));
    assertEquals("ThrottlingException", wire.get("error_type"));
  }

  @Test
  void otherAwsServicesAreLeftAlone() {
    ExecutionAttributes attributes = new ExecutionAttributes();
    InterceptorContext context = InterceptorContext.builder()
        .request(new Request())
        .httpRequest(SdkHttpRequest.builder().protocol("https").host("s3.us-east-1.amazonaws.com")
            .encodedPath("/bucket/model/x/converse").method(SdkHttpMethod.GET).build())
        .build();
    interceptor.beforeTransmission(context, attributes);
    InputStream body = new ByteArrayInputStream(new byte[] {1, 2, 3});
    InterceptorContext responded = context.toBuilder().httpResponse(response(200, "application/octet-stream"))
        .responseBody(body).build();
    assertSame(body, interceptor.modifyHttpResponseContent(responded, attributes).orElseThrow());
    assertTrue(client.wires().isEmpty());
  }

  @Test
  void aSecondClassLoaderNeverBreaksAwsClients() throws Exception {
    // The AWS SDK refuses two execution attributes of one name; loading the interceptor again (an
    // app server, a fat-jar launcher) must not make every AWS client fail to build.
    java.nio.file.Path classes = java.nio.file.Path.of("target", "classes");
    for (int i = 0; i < 2; i++) {
      ClassLoader isolated = new ClassLoader(getClass().getClassLoader()) {
        @Override
        protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
          if (!name.startsWith("ai.apilens.aws.")) {
            return super.loadClass(name, resolve);
          }
          synchronized (getClassLoadingLock(name)) {
            Class<?> loaded = findLoadedClass(name);
            if (loaded == null) {
              try {
                byte[] bytes = java.nio.file.Files.readAllBytes(classes.resolve(name.replace('.', '/') + ".class"));
                loaded = defineClass(name, bytes, 0, bytes.length);
              } catch (java.io.IOException ex) {
                throw new ClassNotFoundException(name, ex);
              }
            }
            return loaded;
          }
        }
      };
      Object other = isolated.loadClass(ApiLensBedrockInterceptor.class.getName()).getConstructor().newInstance();
      software.amazon.awssdk.core.interceptor.ExecutionInterceptor loaded =
          (software.amazon.awssdk.core.interceptor.ExecutionInterceptor) other;
      ExecutionAttributes attributes = new ExecutionAttributes();
      InterceptorContext context = context("/model/amazon.nova-lite-v1%3A0/converse");
      loaded.beforeExecution(context, attributes);
      loaded.beforeTransmission(context, attributes);
    }
    // And this class loader's copy still works.
    interceptor.beforeTransmission(context("/model/m/converse"), new ExecutionAttributes());
  }

  @Test
  void theOriginIsTakenOnTheCallersThreadAndTheAttemptFromTheSdkHeader() throws Exception {
    ExecutionAttributes attributes = new ExecutionAttributes();
    InterceptorContext context = InterceptorContext.builder()
        .request(new Request())
        .httpRequest(SdkHttpRequest.builder().protocol("https").host("bedrock-runtime.us-east-1.amazonaws.com")
            .encodedPath("/model/amazon.nova-lite-v1%3A0/converse").method(SdkHttpMethod.POST)
            .putHeader("amz-sdk-request", "attempt=2; max=3").build())
        .build();
    try (var job = ai.apilens.ApiLens.job("bedrock-digest")) {
      interceptor.beforeExecution(context, attributes);
    }
    // An async client (or a retry) transmits on one of the SDK's threads.
    Thread sdkThread = new Thread(() -> interceptor.beforeTransmission(context, attributes));
    sdkThread.start();
    sdkThread.join();
    InterceptorContext responded = context.toBuilder()
        .httpResponse(response(200, "application/json"))
        .responseBody(new ByteArrayInputStream("{\"usage\":{\"inputTokens\":1,\"outputTokens\":1}}"
            .getBytes(StandardCharsets.UTF_8)))
        .build();
    interceptor.modifyHttpResponseContent(responded, attributes).orElseThrow().readAllBytes();
    interceptor.afterExecution(responded, attributes);
    Map<String, Object> wire = client.only();
    assertEquals("job", wire.get("attribution"));
    assertEquals("bedrock-digest", wire.get("job_name"));
    assertEquals(2, wire.get("attempt"));
  }

  @Test
  void aLargeRequestBodyIsNotUsedForTheInputEstimate() {
    // A ConverseStream request with an image: its size is mostly base64, not prompt text.
    ExecutionAttributes attributes = new ExecutionAttributes();
    InterceptorContext context = InterceptorContext.builder()
        .request(new Request())
        .httpRequest(SdkHttpRequest.builder().protocol("https").host("bedrock-runtime.us-east-1.amazonaws.com")
            .encodedPath("/model/amazon.nova-lite-v1%3A0/converse-stream").method(SdkHttpMethod.POST)
            .putHeader("Content-Length", String.valueOf(5 * 1024 * 1024)).build())
        .build();
    interceptor.beforeExecution(context, attributes);
    interceptor.beforeTransmission(context, attributes);
    byte[] frame = LlmTestSupport.eventMessage("contentBlockDelta", "{\"contentBlockIndex\":0,\"delta\":{\"text\":\"A cat\"}}");
    Publisher<ByteBuffer> source = subscriber -> subscriber.onSubscribe(new Subscription() {
      private boolean sent;

      @Override
      public void request(long n) {
        if (!sent) {
          sent = true;
          subscriber.onNext(ByteBuffer.wrap(frame));
        }
      }

      @Override
      public void cancel() {}
    });
    InterceptorContext responded = context.toBuilder()
        .httpResponse(response(200, "application/vnd.amazon.eventstream")).responsePublisher(source).build();
    interceptor.modifyAsyncHttpResponseContent(responded, attributes).orElseThrow().subscribe(new Subscriber<>() {
      private Subscription subscription;

      @Override
      public void onSubscribe(Subscription s) {
        subscription = s;
        s.request(1);
      }

      @Override
      public void onNext(ByteBuffer buffer) {
        subscription.cancel(); // the app stops reading
      }

      @Override
      public void onError(Throwable t) {}

      @Override
      public void onComplete() {}
    });
    Map<String, Object> wire = client.only();
    assertEquals("aborted", wire.get("finish_reason"));
    assertEquals(true, wire.get("usage_estimated"));
    assertEquals(0L, ((Map<?, ?>) wire.get("usage")).get("input"));
    assertEquals(2L, ((Map<?, ?>) wire.get("usage")).get("output"));
  }

  private static InterceptorContext context(String path) {
    return InterceptorContext.builder()
        .request(new Request())
        .httpRequest(SdkHttpRequest.builder().protocol("https").host("bedrock-runtime.us-east-1.amazonaws.com")
            .encodedPath(path).method(SdkHttpMethod.POST).build())
        .build();
  }

  private static SdkHttpResponse response(int status, String contentType) {
    return SdkHttpResponse.builder().statusCode(status)
        .putHeader("Content-Type", contentType)
        .putHeader("x-amzn-RequestId", "req-123")
        .build();
  }

  /** The smallest SdkRequest the interceptor context accepts. */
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
