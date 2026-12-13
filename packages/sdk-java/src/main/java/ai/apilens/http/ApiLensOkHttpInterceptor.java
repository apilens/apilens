package ai.apilens.http;

import java.io.IOException;
import okhttp3.Interceptor;
import okhttp3.Request;
import okhttp3.Response;

/**
 * OkHttp application interceptor: child {@code http} spans and {@code traceparent} propagation
 * through an {@link ApiLensHttpTracing}:
 *
 * <pre>{@code
 * OkHttpClient ok = new OkHttpClient.Builder()
 *     .addInterceptor(new ApiLensOkHttpInterceptor(tracing))
 *     .build();
 * }</pre>
 *
 * <p>Without a current request the call is passed through untouched. Interceptors of an {@code
 * enqueue}d call run on OkHttp's dispatcher thread, where the request's context is not current.
 */
public final class ApiLensOkHttpInterceptor implements Interceptor {
  private final ApiLensHttpTracing tracing;

  /** Spans through {@code tracing}. */
  public ApiLensOkHttpInterceptor(ApiLensHttpTracing tracing) {
    this.tracing = tracing;
  }

  @Override
  public Response intercept(Chain chain) throws IOException {
    Request request = chain.request();
    ApiLensHttpTracing.OutboundSpan span =
        tracing == null ? null : tracing.start(request.method(), request.url().uri());
    if (span == null) {
      return chain.proceed(request);
    }
    if (request.header("traceparent") == null) {
      request = request.newBuilder()
          .header("traceparent", span.traceparent())
          .header("tracestate", span.tracestate(String.join(",", request.headers("tracestate"))))
          .build();
    }
    Response response;
    try {
      response = chain.proceed(request);
    } catch (IOException | RuntimeException | Error ex) {
      span.end(0, ex);
      throw ex;
    }
    span.end(response.code(), null);
    return response;
  }
}
