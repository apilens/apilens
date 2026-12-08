package ai.apilens.http;

import ai.apilens.llm.LlmCall;
import ai.apilens.llm.LlmHttp;
import ai.apilens.llm.LlmProviders;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.Authenticator;
import java.net.CookieHandler;
import java.net.ProxySelector;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;

/**
 * A {@link HttpClient} that turns each call made during a captured request into a child {@code
 * http} span and sends {@code traceparent} downstream. Wrap a client once with {@link #wrap} and
 * use the result everywhere; Spring Boot wraps {@code HttpClient} beans automatically.
 *
 * <p>A call to an LLM provider is also recorded as an LLM call (see {@link LlmHttp}): the response
 * body is observed by the app's own {@code BodyHandler}, chunk by chunk, without being changed.
 */
public final class ApiLensHttpClient extends HttpClient {
  private final HttpClient delegate;
  private final ApiLensHttpTracing tracing;

  private ApiLensHttpClient(HttpClient delegate, ApiLensHttpTracing tracing) {
    this.delegate = delegate;
    this.tracing = tracing;
  }

  /** Wraps {@code client}; a client that is already wrapped is returned as is. */
  public static HttpClient wrap(HttpClient client, ApiLensHttpTracing tracing) {
    if (client == null || client instanceof ApiLensHttpClient) {
      return client;
    }
    return new ApiLensHttpClient(client, tracing);
  }

  /** The wrapped client. */
  public HttpClient delegate() {
    return delegate;
  }

  @Override
  public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> responseBodyHandler)
      throws IOException, InterruptedException {
    ApiLensHttpTracing.OutboundSpan span = tracing.start(request.method(), request.uri());
    LlmProviders.Target target = LlmHttp.target(request.uri());
    if (span == null && target == null) {
      return delegate.send(request, responseBodyHandler);
    }
    LlmCall llm = beginLlm(target, request, span);
    HttpRequest sent = span == null ? request : withTraceparent(request, span);
    HttpResponse.BodyHandler<T> handler = llm == null ? responseBodyHandler : observing(responseBodyHandler, llm);
    HttpResponse<T> response;
    try {
      if (llm == null) {
        response = delegate.send(sent, handler);
      } else {
        try (LlmHttp.Capturing ignored = LlmHttp.capturing()) {
          response = delegate.send(sent, handler);
        }
      }
    } catch (IOException | InterruptedException | RuntimeException | Error ex) {
      if (span != null) {
        span.end(0, ex);
      }
      if (llm != null) {
        llm.fail(ex);
      }
      throw ex;
    }
    if (span != null) {
      span.end(response.statusCode(), null);
    }
    return response;
  }

  @Override
  public <T> CompletableFuture<HttpResponse<T>> sendAsync(
      HttpRequest request, HttpResponse.BodyHandler<T> responseBodyHandler) {
    return sendAsync(request, responseBodyHandler, null);
  }

  @Override
  public <T> CompletableFuture<HttpResponse<T>> sendAsync(
      HttpRequest request,
      HttpResponse.BodyHandler<T> responseBodyHandler,
      HttpResponse.PushPromiseHandler<T> pushPromiseHandler) {
    ApiLensHttpTracing.OutboundSpan span = tracing.start(request.method(), request.uri());
    LlmProviders.Target target = LlmHttp.target(request.uri());
    if (span == null && target == null) {
      return delegate.sendAsync(request, responseBodyHandler, pushPromiseHandler);
    }
    LlmCall llm = beginLlm(target, request, span);
    HttpResponse.BodyHandler<T> handler = llm == null ? responseBodyHandler : observing(responseBodyHandler, llm);
    CompletableFuture<HttpResponse<T>> future;
    try {
      future = delegate.sendAsync(span == null ? request : withTraceparent(request, span), handler, pushPromiseHandler);
    } catch (RuntimeException | Error ex) {
      if (span != null) {
        span.end(0, ex);
      }
      if (llm != null) {
        llm.fail(ex);
      }
      throw ex;
    }
    return future.whenComplete((response, error) -> {
      if (error != null) {
        if (span != null) {
          span.end(0, error);
        }
        if (llm != null) {
          llm.fail(error);
        }
      } else if (span != null) {
        span.end(response.statusCode(), null);
      }
    });
  }

  private static LlmCall beginLlm(LlmProviders.Target target, HttpRequest request,
      ApiLensHttpTracing.OutboundSpan span) {
    if (target == null) {
      return null;
    }
    return LlmHttp.begin(target, name -> request.headers().firstValue(name).orElse(null),
        requestBody(request), null, span == null ? "" : span.traceId(), span == null ? "" : span.spanId());
  }

  /**
   * The request body, read again from its publisher: only for the JDK's in-memory publishers
   * ({@code ofString}, {@code ofByteArray}), which can be subscribed to any number of times. Any
   * other publisher (a stream, a file, the app's own) is left alone.
   */
  static byte[] requestBody(HttpRequest request) {
    try {
      HttpRequest.BodyPublisher publisher = request.bodyPublisher().orElse(null);
      if (publisher == null) {
        return null;
      }
      String name = publisher.getClass().getName();
      boolean inMemory = name.startsWith("jdk.internal.net.http.RequestPublishers$")
          && (name.endsWith("$ByteArrayPublisher") || name.endsWith("$StringPublisher"));
      long length = publisher.contentLength();
      if (!inMemory || length <= 0 || length > LlmHttp.MAX_REQUEST_BYTES) {
        return null;
      }
      CompletableFuture<byte[]> out = new CompletableFuture<>();
      ByteArrayOutputStream copy = new ByteArrayOutputStream((int) length);
      publisher.subscribe(new Flow.Subscriber<ByteBuffer>() {
        @Override
        public void onSubscribe(Flow.Subscription subscription) {
          subscription.request(Long.MAX_VALUE);
        }

        @Override
        public void onNext(ByteBuffer item) {
          byte[] bytes = new byte[item.remaining()];
          item.duplicate().get(bytes);
          copy.write(bytes, 0, bytes.length);
        }

        @Override
        public void onError(Throwable throwable) {
          out.complete(null);
        }

        @Override
        public void onComplete() {
          out.complete(copy.toByteArray());
        }
      });
      return out.get(1, TimeUnit.SECONDS);
    } catch (Exception ex) {
      return null;
    }
  }

  /** {@code handler}'s subscriber, with every body chunk fed to {@code llm} as the app consumes it. */
  private static <T> HttpResponse.BodyHandler<T> observing(HttpResponse.BodyHandler<T> handler, LlmCall llm) {
    return info -> {
      llm.onResponse(info.statusCode(), name -> info.headers().firstValue(name).orElse(null));
      return new ObservingSubscriber<>(handler.apply(info), llm);
    };
  }

  private static final class ObservingSubscriber<T> implements HttpResponse.BodySubscriber<T> {
    private final HttpResponse.BodySubscriber<T> delegate;
    private final LlmCall llm;

    ObservingSubscriber(HttpResponse.BodySubscriber<T> delegate, LlmCall llm) {
      this.delegate = delegate;
      this.llm = llm;
    }

    @Override
    public CompletionStage<T> getBody() {
      return delegate.getBody();
    }

    @Override
    public void onSubscribe(Flow.Subscription subscription) {
      delegate.onSubscribe(new Flow.Subscription() {
        @Override
        public void request(long n) {
          subscription.request(n);
        }

        @Override
        public void cancel() {
          // The app stopped reading (closed the body stream) before its end.
          llm.abort();
          subscription.cancel();
        }
      });
    }

    @Override
    public void onNext(List<ByteBuffer> item) {
      for (ByteBuffer buffer : item) {
        llm.feed(buffer);
      }
      delegate.onNext(item);
    }

    @Override
    public void onError(Throwable throwable) {
      llm.fail(throwable);
      delegate.onError(throwable);
    }

    @Override
    public void onComplete() {
      llm.complete();
      delegate.onComplete();
    }
  }

  private static HttpRequest withTraceparent(HttpRequest request, ApiLensHttpTracing.OutboundSpan span) {
    if (request.headers().firstValue("traceparent").isPresent()) {
      return request;
    }
    String existing = String.join(",", request.headers().allValues("tracestate"));
    return HttpRequest.newBuilder(request, (name, value) -> !"tracestate".equalsIgnoreCase(name))
        .header("traceparent", span.traceparent())
        .header("tracestate", span.tracestate(existing))
        .build();
  }

  @Override
  public Optional<CookieHandler> cookieHandler() {
    return delegate.cookieHandler();
  }

  @Override
  public Optional<Duration> connectTimeout() {
    return delegate.connectTimeout();
  }

  @Override
  public Redirect followRedirects() {
    return delegate.followRedirects();
  }

  @Override
  public Optional<ProxySelector> proxy() {
    return delegate.proxy();
  }

  @Override
  public SSLContext sslContext() {
    return delegate.sslContext();
  }

  @Override
  public SSLParameters sslParameters() {
    return delegate.sslParameters();
  }

  @Override
  public Optional<Authenticator> authenticator() {
    return delegate.authenticator();
  }

  @Override
  public Version version() {
    return delegate.version();
  }

  @Override
  public Optional<Executor> executor() {
    return delegate.executor();
  }

  @Override
  public WebSocket.Builder newWebSocketBuilder() {
    return delegate.newWebSocketBuilder();
  }
}
