package ai.apilens.http;

import ai.apilens.llm.LlmCall;
import ai.apilens.llm.LlmHttp;
import ai.apilens.llm.LlmProviders;
import java.io.IOException;
import okhttp3.Interceptor;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import okio.BufferedSink;
import okio.BufferedSource;
import okio.ForwardingSink;
import okio.ForwardingSource;
import okio.Okio;

/**
 * OkHttp application interceptor: child {@code http} spans and {@code traceparent} propagation
 * (with an {@link ApiLensHttpTracing}), and LLM call capture for calls to LLM providers. Covers
 * the OpenAI Java SDK, which sends through OkHttp:
 *
 * <pre>{@code
 * OpenAIClient openai = OpenAIOkHttpClient.builder()
 *     .fromEnv()
 *     .addInterceptor(new ApiLensOkHttpInterceptor(tracing))
 *     .build();
 * }</pre>
 *
 * <p>Spring Boot adds it to {@code OkHttpClient} beans. A call to a host that is not an LLM
 * provider is passed through untouched (and, without a current request, not even wrapped). The
 * request body of an LLM call is copied (up to a cap) as OkHttp writes it, never read twice. Interceptors of an {@code enqueue}d call run on OkHttp's dispatcher
 * thread, where the request's context is not current: such calls are recorded but attributed only
 * when the app carried the context there itself.
 */
public final class ApiLensOkHttpInterceptor implements Interceptor {
  private final ApiLensHttpTracing tracing;

  /** LLM call capture only, no spans. */
  public ApiLensOkHttpInterceptor() {
    this(null);
  }

  /** Spans through {@code tracing} (may be null) and LLM call capture. */
  public ApiLensOkHttpInterceptor(ApiLensHttpTracing tracing) {
    this.tracing = tracing;
  }

  @Override
  public Response intercept(Chain chain) throws IOException {
    Request request = chain.request();
    java.net.URI uri = request.url().uri();
    ApiLensHttpTracing.OutboundSpan span = tracing == null ? null : tracing.start(request.method(), uri);
    LlmProviders.Target target = LlmHttp.target(uri);
    if (span == null && target == null) {
      return chain.proceed(request);
    }
    if (span != null && request.header("traceparent") == null) {
      request = request.newBuilder()
          .header("traceparent", span.traceparent())
          .header("tracestate", span.tracestate(String.join(",", request.headers("tracestate"))))
          .build();
    }
    LlmCall llm = target == null ? null : LlmHttp.begin(target, request::header, null, null,
        span == null ? "" : span.traceId(), span == null ? "" : span.spanId());
    RequestBody requestBody = request.body();
    if (llm != null && requestBody != null && !requestBody.isDuplex()) {
      // The body is copied while OkHttp writes it, never written a second time: a body that
      // streams from an InputStream would otherwise reach the provider empty.
      request = request.newBuilder().method(request.method(), new ObservedRequestBody(requestBody, llm)).build();
    }
    Request sent = request;
    Response response;
    try {
      if (llm == null) {
        response = chain.proceed(sent);
      } else {
        try (LlmHttp.Capturing ignored = LlmHttp.capturing()) {
          response = chain.proceed(sent);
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
      span.end(response.code(), null);
    }
    if (llm == null) {
      return response;
    }
    try {
      llm.onResponse(response.code(), response::header);
      ResponseBody body = response.body();
      if (body == null) {
        llm.complete();
        return response;
      }
      return response.newBuilder().body(new ObservedBody(body, llm)).build();
    } catch (RuntimeException ex) {
      llm.complete();
      return response;
    }
  }

  /** The app's request body, its bytes copied (up to the cap) for the model and stream flag as OkHttp writes them. */
  private static final class ObservedRequestBody extends RequestBody {
    private final RequestBody delegate;
    private final LlmCall llm;

    ObservedRequestBody(RequestBody delegate, LlmCall llm) {
      this.delegate = delegate;
      this.llm = llm;
    }

    @Override
    public MediaType contentType() {
      return delegate.contentType();
    }

    @Override
    public long contentLength() throws IOException {
      return delegate.contentLength();
    }

    @Override
    public boolean isOneShot() {
      return delegate.isOneShot();
    }

    @Override
    public boolean isDuplex() {
      return delegate.isDuplex();
    }

    @Override
    public void writeTo(BufferedSink sink) throws IOException {
      Buffer copy = new Buffer();
      boolean[] overflow = {false};
      boolean[] closed = {false};
      BufferedSink tee = Okio.buffer(new ForwardingSink(sink) {
        @Override
        public void write(Buffer source, long byteCount) throws IOException {
          if (!overflow[0]) {
            if (copy.size() + byteCount > LlmHttp.MAX_REQUEST_BYTES) {
              overflow[0] = true;
              copy.clear();
            } else {
              source.copyTo(copy, 0, byteCount);
            }
          }
          super.write(source, byteCount);
        }

        @Override
        public void close() throws IOException {
          // The app's body may close the sink it was given (Jackson's writeValue(OutputStream)
          // does): it reaches OkHttp's sink as it would without us.
          closed[0] = true;
          super.close();
        }
      });
      // A body that throws part-way propagates its own exception; nothing of ours runs after it.
      delegate.writeTo(tee);
      if (!closed[0]) {
        tee.emit();
      }
      if (!overflow[0]) {
        LlmHttp.requestBody(llm, copy.readByteArray());
      }
    }
  }

  /** A response body whose bytes are fed to the call as the app reads them. */
  private static final class ObservedBody extends ResponseBody {
    private final ResponseBody delegate;
    private final LlmCall llm;
    private BufferedSource source;

    ObservedBody(ResponseBody delegate, LlmCall llm) {
      this.delegate = delegate;
      this.llm = llm;
      LlmHttp.finishWhenUnreachable(this, llm);
    }

    @Override
    public MediaType contentType() {
      return delegate.contentType();
    }

    @Override
    public long contentLength() {
      return delegate.contentLength();
    }

    @Override
    public synchronized BufferedSource source() {
      if (source == null) {
        source = Okio.buffer(new Observed(delegate.source()));
      }
      return source;
    }

    /** Inner (not static): holds the body reachable while the app reads its source. */
    private final class Observed extends ForwardingSource {
      Observed(okio.Source delegate) {
        super(delegate);
      }

      @Override
      public long read(Buffer sink, long byteCount) throws IOException {
        long n;
        try {
          n = super.read(sink, byteCount);
        } catch (IOException | RuntimeException ex) {
          llm.fail(ex);
          throw ex;
        }
        if (n < 0) {
          llm.complete();
        } else if (n > 0) {
          try {
            Buffer copy = new Buffer();
            sink.copyTo(copy, sink.size() - n, n);
            byte[] bytes = copy.readByteArray();
            llm.feed(bytes, 0, bytes.length);
          } catch (RuntimeException ex) {
            // the bytes stay the app's; only the record loses them
          }
        }
        return n;
      }

      @Override
      public void close() throws IOException {
        try {
          super.close();
        } finally {
          llm.abort();
        }
      }
    }
  }
}
