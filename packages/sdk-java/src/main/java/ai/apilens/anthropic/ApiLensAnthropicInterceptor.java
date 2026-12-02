package ai.apilens.anthropic;

import ai.apilens.llm.LlmCall;
import ai.apilens.llm.LlmHttp;
import ai.apilens.llm.LlmProviders;
import com.anthropic.core.RequestOptions;
import com.anthropic.core.http.Headers;
import com.anthropic.core.http.HttpClient;
import com.anthropic.core.http.HttpRequest;
import com.anthropic.core.http.HttpRequestBody;
import com.anthropic.core.http.HttpResponse;
import com.anthropic.core.http.Interceptor;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URI;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/**
 * LLM capture for the Anthropic Java SDK ({@code com.anthropic:anthropic-java}, 3.x), whose OkHttp
 * client takes the SDK's own interceptors rather than OkHttp's:
 *
 * <pre>{@code
 * AnthropicClient anthropic = AnthropicOkHttpClient.builder()
 *     .fromEnv()
 *     .addInterceptor(new ApiLensAnthropicInterceptor())
 *     .build();
 * }</pre>
 *
 * <p>Calls to the Messages API (direct, or Claude on Bedrock and Vertex through the SDK's
 * backends) are recorded like any other LLM call: the response body is read as the SDK reads it,
 * streams included, without being changed. Nothing is recorded until LLM capture is on.
 */
public final class ApiLensAnthropicInterceptor implements Interceptor {
  @Override
  public HttpClient intercept(HttpClient delegate) {
    return new Client(delegate);
  }

  private static final class Client implements HttpClient {
    private final HttpClient delegate;

    Client(HttpClient delegate) {
      this.delegate = delegate;
    }

    @Override
    public HttpResponse execute(HttpRequest request, RequestOptions options) {
      LlmCall call = begin(request);
      if (call == null) {
        return delegate.execute(request, options);
      }
      HttpResponse response;
      try (LlmHttp.Capturing ignored = LlmHttp.capturing()) {
        response = delegate.execute(request, options);
      } catch (RuntimeException | Error ex) {
        call.fail(ex);
        throw ex;
      }
      return observe(response, call);
    }

    @Override
    public CompletableFuture<HttpResponse> executeAsync(HttpRequest request, RequestOptions options) {
      LlmCall call = begin(request);
      if (call == null) {
        return delegate.executeAsync(request, options);
      }
      CompletableFuture<HttpResponse> future;
      try {
        future = delegate.executeAsync(request, options);
      } catch (RuntimeException | Error ex) {
        call.fail(ex);
        throw ex;
      }
      return future
          .whenComplete((response, error) -> {
            if (error != null) {
              call.fail(error);
            }
          })
          .thenApply(response -> observe(response, call));
    }

    @Override
    public void close() {
      delegate.close();
    }
  }

  private static LlmCall begin(HttpRequest request) {
    try {
      LlmProviders.Target target = LlmHttp.target(URI.create(request.url()));
      if (target == null) {
        return null;
      }
      return LlmHttp.begin(target, name -> first(request.headers(), name), body(request), null, "", "");
    } catch (RuntimeException ex) {
      return null;
    }
  }

  /**
   * The request body, only when the SDK promises it can be written again ({@code repeatable}, its
   * JSON bodies) and its length is known and under the cap; otherwise the call is recorded without
   * the body's model and stream flag.
   */
  private static byte[] body(HttpRequest request) {
    try {
      HttpRequestBody body = request.body().orElse(null);
      long length = body == null ? -1 : body.contentLength();
      if (body == null || !body.repeatable() || length < 0 || length > LlmHttp.MAX_REQUEST_BYTES) {
        return null;
      }
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      body.writeTo(out);
      return out.size() > LlmHttp.MAX_REQUEST_BYTES ? null : out.toByteArray();
    } catch (RuntimeException ex) {
      return null;
    }
  }

  private static String first(Headers headers, String name) {
    List<String> values = headers.values(name);
    return values == null || values.isEmpty() ? null : values.get(0);
  }

  private static HttpResponse observe(HttpResponse response, LlmCall call) {
    try {
      call.onResponse(response.statusCode(), name -> first(response.headers(), name));
      return new ObservedResponse(response, call);
    } catch (RuntimeException ex) {
      call.complete();
      return response;
    }
  }

  /** The SDK's response, its body fed to the call as the SDK reads it. */
  private static final class ObservedResponse implements HttpResponse {
    private final HttpResponse delegate;
    private final LlmCall call;
    private InputStream body;

    ObservedResponse(HttpResponse delegate, LlmCall call) {
      this.delegate = delegate;
      this.call = call;
      LlmHttp.finishWhenUnreachable(this, call);
    }

    @Override
    public int statusCode() {
      return delegate.statusCode();
    }

    @Override
    public Headers headers() {
      return delegate.headers();
    }

    @Override
    public synchronized InputStream body() {
      if (body == null) {
        body = LlmHttp.tee(delegate.body(), call, this);
      }
      return body;
    }

    @Override
    public void close() {
      try {
        delegate.close();
      } finally {
        call.abort();
      }
    }
  }
}
