package ai.apilens.http;

import ai.apilens.llm.LlmCall;
import ai.apilens.llm.LlmHttp;
import ai.apilens.llm.LlmProviders;
import java.io.IOException;
import java.io.InputStream;
import java.util.function.Supplier;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpRequest;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.client.ClientHttpRequestExecution;
import org.springframework.http.client.ClientHttpRequestInterceptor;
import org.springframework.http.client.ClientHttpResponse;

/**
 * Child {@code http} spans and {@code traceparent} propagation for {@code RestTemplate} and
 * {@code RestClient}. Spring Boot adds it to every builder-made client automatically; add it by
 * hand to a client created with {@code new RestTemplate()}.
 *
 * <p>A call to an LLM provider is also recorded as an LLM call (see {@link LlmHttp}), whether or
 * not a request is being captured: its response body is read as the app reads it.
 */
public final class ApiLensClientHttpRequestInterceptor implements ClientHttpRequestInterceptor {
  private final ApiLensHttpTracing tracing;

  public ApiLensClientHttpRequestInterceptor(ApiLensHttpTracing tracing) {
    this.tracing = tracing;
  }

  @Override
  public ClientHttpResponse intercept(HttpRequest request, byte[] body, ClientHttpRequestExecution execution)
      throws IOException {
    ApiLensHttpTracing.OutboundSpan span = tracing.start(request.getMethod().name(), request.getURI());
    LlmProviders.Target target = LlmHttp.target(request.getURI());
    if (span == null && target == null) {
      return execution.execute(request, body);
    }
    if (span != null && !request.getHeaders().containsKey("traceparent")) {
      request.getHeaders().set("traceparent", span.traceparent());
      request.getHeaders().set(
          "tracestate", span.tracestate(String.join(",", request.getHeaders().getOrEmpty("tracestate"))));
    }
    LlmCall llm = LlmHttp.begin(target, request.getHeaders()::getFirst, body, null,
        span == null ? "" : span.traceId(), span == null ? "" : span.spanId());
    ClientHttpResponse response;
    try {
      if (llm == null) {
        response = execution.execute(request, body);
      } else {
        try (LlmHttp.Capturing ignored = LlmHttp.capturing()) {
          response = execution.execute(request, body);
        }
      }
    } catch (IOException | RuntimeException | Error ex) {
      if (span != null) {
        span.end(0, ex);
      }
      if (llm != null) {
        llm.fail(ex);
      }
      throw ex;
    }
    if (span != null) {
      span.end(statusCode(response), null);
    }
    return llm == null ? response : new LlmResponse(response, llm);
  }

  private static int statusCode(ClientHttpResponse response) {
    try {
      return response.getStatusCode().value();
    } catch (IOException | RuntimeException ex) {
      return 0;
    }
  }

  /** The response of an LLM call: its body is fed to the call as the app reads it. */
  private static final class LlmResponse implements ClientHttpResponse {
    private final ClientHttpResponse delegate;
    private final LlmCall call;
    private final Supplier<InputStream> body;

    LlmResponse(ClientHttpResponse delegate, LlmCall call) {
      this.delegate = delegate;
      this.call = call;
      HttpHeaders headers = delegate.getHeaders();
      call.onResponse(statusCode(delegate), headers::getFirst);
      this.body = LlmHttp.teeOnce(() -> {
        try {
          return delegate.getBody();
        } catch (IOException ex) {
          throw new java.io.UncheckedIOException(ex);
        }
      }, call, this);
      LlmHttp.finishWhenUnreachable(this, call);
    }

    @Override
    public HttpStatusCode getStatusCode() throws IOException {
      return delegate.getStatusCode();
    }

    @Override
    public String getStatusText() throws IOException {
      return delegate.getStatusText();
    }

    @Override
    public HttpHeaders getHeaders() {
      return delegate.getHeaders();
    }

    @Override
    public InputStream getBody() throws IOException {
      try {
        return body.get();
      } catch (java.io.UncheckedIOException ex) {
        call.fail(ex.getCause());
        throw ex.getCause();
      }
    }

    @Override
    public void close() {
      try {
        delegate.close();
      } finally {
        // Closed before the body's end: the app stopped reading. Closed after a complete JSON
        // body, the call finishes as complete (see LlmCall).
        call.abort();
      }
    }
  }
}
