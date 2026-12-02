package ai.apilens.aws;

import ai.apilens.llm.LlmCall;
import ai.apilens.llm.LlmHttp;
import ai.apilens.llm.LlmProviders;
import java.io.InputStream;
import java.net.URI;
import java.nio.ByteBuffer;
import java.util.Optional;
import java.util.function.Function;
import org.reactivestreams.Publisher;
import org.reactivestreams.Subscriber;
import org.reactivestreams.Subscription;
import software.amazon.awssdk.core.interceptor.Context;
import software.amazon.awssdk.core.interceptor.ExecutionAttribute;
import software.amazon.awssdk.core.interceptor.ExecutionAttributes;
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor;
import software.amazon.awssdk.http.SdkHttpRequest;
import software.amazon.awssdk.http.SdkHttpResponse;

/**
 * LLM capture for Amazon Bedrock on the AWS SDK for Java 2.x ({@code bedrock-runtime}): {@code
 * Converse}, {@code ConverseStream}, {@code InvokeModel} and {@code InvokeModelWithResponseStream}
 * (spec A20). The AWS SDK sends through its own HTTP clients (Apache, Netty, CRT), so the call is
 * read at the SDK's interceptor layer: the model from the URL, usage from the Converse body, the
 * {@code x-amzn-bedrock-*-token-count} headers (InvokeModel, any model family) or the event
 * stream's last messages.
 *
 * <p>Registered for every AWS client by the SDK itself ({@code
 * software/amazon/awssdk/global/handlers/execution.interceptors} in this jar); a call to any other
 * AWS service costs one host check. Nothing is recorded until LLM capture is on ({@code
 * ApiLensLlm.instrument}, or the Spring Boot auto-configuration). Every hook swallows its own
 * errors.
 */
public final class ApiLensBedrockInterceptor implements ExecutionInterceptor {
  /**
   * The execution attributes, created on first use: the AWS SDK refuses a second attribute of the
   * same name (this class loaded by two class loaders), and that must never break an AWS client.
   * Each load takes a random UUID suffix, so names never collide; the AWS SDK keeps every name it
   * has seen, so one pair of names accumulates per redeploy in a long-lived JVM (an app server),
   * a few dozen bytes each. If creation still fails the interceptor does nothing.
   */
  private static final class Attributes {
    final ExecutionAttribute<LlmCall> call;
    final ExecutionAttribute<Object> origin;

    private Attributes(String suffix) {
      call = new ExecutionAttribute<>("ApiLensLlmCall" + suffix);
      origin = new ExecutionAttribute<>("ApiLensLlmOrigin" + suffix);
    }
  }

  private static volatile Attributes attributes;
  private static volatile boolean unavailable;

  static Attributes attributes() {
    Attributes value = attributes;
    if (value != null || unavailable) {
      return value;
    }
    synchronized (ApiLensBedrockInterceptor.class) {
      if (attributes == null && !unavailable) {
        try {
          attributes = new Attributes("-" + java.util.UUID.randomUUID());
        } catch (RuntimeException | LinkageError ex) {
          unavailable = true;
        }
      }
      return attributes;
    }
  }

  private static LlmCall call(ExecutionAttributes execution) {
    Attributes keys = attributes();
    try {
      return keys == null ? null : execution.getAttribute(keys.call);
    } catch (RuntimeException ex) {
      return null;
    }
  }

  /** On the caller's thread: what made the call (the request, job), before the SDK moves it to its own threads. */
  @Override
  public void beforeExecution(Context.BeforeExecution context, ExecutionAttributes execution) {
    try {
      Attributes keys = attributes();
      if (keys == null || !LlmHttp.enabled()) {
        return;
      }
      Object origin = LlmHttp.origin();
      if (origin != null) {
        execution.putAttribute(keys.origin, origin);
      }
    } catch (RuntimeException ex) {
      // telemetry must never break the call
    }
  }

  @Override
  public void beforeTransmission(Context.BeforeTransmission context, ExecutionAttributes execution) {
    try {
      Attributes keys = attributes();
      if (keys == null) {
        return;
      }
      LlmCall previous = execution.getAttribute(keys.call);
      if (previous != null) {
        // A retry: the previous attempt's response was already read.
        previous.complete();
      }
      SdkHttpRequest request = context.httpRequest();
      LlmProviders.Target target = LlmHttp.target(uri(request));
      if (target == null || !"bedrock".equals(target.provider())) {
        return;
      }
      // The model is in the URL; the body (often an async publisher) is not read. The origin was
      // captured on the caller's thread: this may be an SDK thread (async client, retry).
      LlmCall call = LlmHttp.beginFrom(target, name -> request.firstMatchingHeader(name).orElse(null), null,
          execution.getAttribute(keys.origin), "", "");
      if (call != null) {
        LlmHttp.requestSize(call, requestSize(context, request));
        if (LlmHttp.capturesContent(call)) {
          LlmHttp.contentRequest(call, contentBody(context));
        }
        execution.putAttribute(keys.call, call);
      }
    } catch (RuntimeException ex) {
      // telemetry must never break the call
    }
  }

  /**
   * Largest request body whose size stands in for the prompt when a stream reports no usage. A
   * bigger one carries images or documents (base64) the body is not read for: its input is not
   * estimated at all rather than at thousands of phantom tokens.
   */
  static final long MAX_ESTIMATED_REQUEST_BYTES = 32 * 1024;

  /** The request body's size, from what the SDK already knows (the body itself is never read); 0 above the estimate cap. */
  private static long requestSize(Context.BeforeTransmission context, SdkHttpRequest request) {
    long size = declaredSize(context, request);
    return size > MAX_ESTIMATED_REQUEST_BYTES ? 0 : size;
  }

  private static long declaredSize(Context.BeforeTransmission context, SdkHttpRequest request) {
    try {
      Optional<String> header = request.firstMatchingHeader("Content-Length");
      if (header.isPresent()) {
        return Long.parseLong(header.get().trim());
      }
      if (context.requestBody().isPresent()) {
        return context.requestBody().get().optionalContentLength().orElse(0L);
      }
      if (context.asyncRequestBody().isPresent()) {
        return context.asyncRequestBody().get().contentLength().orElse(0L);
      }
    } catch (RuntimeException ex) {
      // unknown: no input estimate
    }
    return 0;
  }

  /**
   * The marshalled request body, for opt-in content capture only: read from the SDK's content
   * stream provider, which hands out a fresh stream per call (the SDK re-reads it on retries), so
   * the bytes sent are not consumed. An async-only body (a publisher) is not read: subscribing
   * could consume it. Null when unknown or larger than the capture limit.
   */
  private static byte[] contentBody(Context.BeforeTransmission context) {
    try {
      if (context.requestBody().isEmpty()) {
        return null;
      }
      software.amazon.awssdk.core.sync.RequestBody body = context.requestBody().get();
      long declared = body.optionalContentLength().orElse(-1L);
      if (declared > LlmHttp.MAX_REQUEST_BYTES) {
        return null;
      }
      try (InputStream in = body.contentStreamProvider().newStream()) {
        byte[] bytes = in.readNBytes(LlmHttp.MAX_REQUEST_BYTES + 1);
        return bytes.length > LlmHttp.MAX_REQUEST_BYTES ? null : bytes;
      }
    } catch (Exception | LinkageError ex) {
      return null;
    }
  }

  private static URI uri(SdkHttpRequest request) {
    return URI.create(request.protocol() + "://" + request.host()
        + (request.port() > 0 ? ":" + request.port() : "") + request.encodedPath());
  }

  @Override
  public Optional<InputStream> modifyHttpResponseContent(Context.ModifyHttpResponse context,
      ExecutionAttributes attributes) {
    Optional<InputStream> body = context.responseBody();
    LlmCall call = call(attributes);
    if (call == null) {
      return body;
    }
    try {
      call.onResponse(context.httpResponse().statusCode(), headers(context.httpResponse()));
      if (body.isEmpty()) {
        call.complete();
        return body;
      }
      return Optional.of(LlmHttp.tee(body.get(), call, null));
    } catch (RuntimeException ex) {
      return body;
    }
  }

  @Override
  public Optional<Publisher<ByteBuffer>> modifyAsyncHttpResponseContent(Context.ModifyHttpResponse context,
      ExecutionAttributes attributes) {
    Optional<Publisher<ByteBuffer>> body = context.responsePublisher();
    LlmCall call = call(attributes);
    if (call == null) {
      return body;
    }
    try {
      call.onResponse(context.httpResponse().statusCode(), headers(context.httpResponse()));
      if (body.isEmpty()) {
        call.complete();
        return body;
      }
      return Optional.of(new ObservedPublisher(body.get(), call));
    } catch (RuntimeException ex) {
      return body;
    }
  }

  @Override
  public void afterExecution(Context.AfterExecution context, ExecutionAttributes attributes) {
    LlmCall call = call(attributes);
    // A JSON body the unmarshaller did not read to its end; a stream finishes with its publisher.
    if (call != null && !call.streaming()) {
      call.complete();
    }
  }

  @Override
  public void onExecutionFailure(Context.FailedExecution context, ExecutionAttributes attributes) {
    LlmCall call = call(attributes);
    if (call == null) {
      return;
    }
    // An error response is recorded as the provider's error (x-amzn-ErrorType, the body's
    // __type), not as the SDK exception wrapping it.
    boolean answered = context.httpResponse().map(SdkHttpResponse::statusCode).filter(status -> status >= 400)
        .isPresent();
    if (answered) {
      call.complete();
    } else {
      call.fail(context.exception());
    }
  }

  private static Function<String, String> headers(SdkHttpResponse response) {
    return name -> response.firstMatchingHeader(name).orElse(null);
  }

  /** The response publisher, each buffer fed to the call (a read-only copy) as the SDK consumes it. */
  private record ObservedPublisher(Publisher<ByteBuffer> delegate, LlmCall call) implements Publisher<ByteBuffer> {
    @Override
    public void subscribe(Subscriber<? super ByteBuffer> subscriber) {
      delegate.subscribe(new Subscriber<ByteBuffer>() {
        @Override
        public void onSubscribe(Subscription subscription) {
          subscriber.onSubscribe(new Subscription() {
            @Override
            public void request(long n) {
              subscription.request(n);
            }

            @Override
            public void cancel() {
              call.abort();
              subscription.cancel();
            }
          });
        }

        @Override
        public void onNext(ByteBuffer buffer) {
          call.feed(buffer);
          subscriber.onNext(buffer);
        }

        @Override
        public void onError(Throwable error) {
          call.fail(error);
          subscriber.onError(error);
        }

        @Override
        public void onComplete() {
          call.complete();
          subscriber.onComplete();
        }
      });
    }
  }
}
