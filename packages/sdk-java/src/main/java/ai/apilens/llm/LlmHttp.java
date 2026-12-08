package ai.apilens.llm;

import ai.apilens.TraceContext;
import ai.apilens.llm.LlmProviders.Target;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.Cleaner;
import java.net.URI;
import java.util.Locale;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * LLM capture on the outbound HTTP clients: the RestTemplate/RestClient interceptor, the
 * WebClient filter, the {@code java.net.http.HttpClient} wrapper and the OkHttp interceptor call
 * these hooks around every send. The OpenAI and Anthropic Java SDKs (OkHttp), Spring AI
 * (RestClient, WebClient) and LangChain4j (java.net.http, RestClient) all send through one of
 * them, so reading the call at this layer covers them whatever their version.
 *
 * <p>A call to a host that is not an LLM provider costs one map lookup and is passed through
 * untouched: its body is neither read nor wrapped. Every hook swallows its own errors.
 */
public final class LlmHttp {
  /** Largest request body read for the model and stream flag. */
  public static final int MAX_REQUEST_BYTES = LlmCall.MAX_BODY_BYTES;

  // Finishes a call whose response the app dropped unread (not_consumed). Its own daemon
  // thread, so the action may take locks.
  private static final Cleaner CLEANER = Cleaner.create();

  // Set while an outer client (RestClient, OkHttp) captures a call on this thread, so a client it
  // sends through (a wrapped java.net.http.HttpClient) does not record the same call again.
  private static final ThreadLocal<Boolean> CAPTURING = new ThreadLocal<>();

  private LlmHttp() {}

  /** True when LLM calls are captured ({@link ApiLensLlm#instrument} ran with capture on). */
  public static boolean enabled() {
    LlmContext.Recorder rec = LlmContext.recorder();
    return rec != null && rec.client().isEnabled() && rec.client().config().captureLlmCalls();
  }

  /** The LLM target of {@code uri}, or {@code null} (not an LLM call, or capture off). */
  public static Target target(URI uri) {
    try {
      LlmContext.Recorder rec = LlmContext.recorder();
      if (uri == null || uri.getHost() == null || rec == null || !enabled() || Boolean.TRUE.equals(CAPTURING.get())) {
        return null;
      }
      return LlmProviders.match(hostKey(uri), uri.getRawPath(), rec.hosts());
    } catch (RuntimeException ex) {
      return null;
    }
  }

  /**
   * Whether a call to {@code uri} is (part of) a captured LLM call: its host is an LLM provider,
   * or an outer client is capturing one on this thread. Such a call has its own record and is not
   * counted as a dependency.
   */
  public static boolean isLlmCall(URI uri) {
    return Boolean.TRUE.equals(CAPTURING.get()) || target(uri) != null;
  }

  /** {@code host} or {@code host:port} when the port is not the scheme's default. */
  static String hostKey(URI uri) {
    String host = uri.getHost().toLowerCase(Locale.ROOT);
    int port = uri.getPort();
    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
    boolean defaultPort = port < 0 || (port == 80 && scheme.equals("http")) || (port == 443 && scheme.equals("https"));
    return defaultPort ? host : host + ":" + port;
  }

  /**
   * Starts the call to {@code target}. {@code requestHeader} looks a request header up by name,
   * {@code body} is the request body when known (else {@link LlmCall#requestBody} later), {@code
   * trace} the request trace a reactive caller knows (may be null), and {@code traceId}/{@code
   * spanId} the outbound span's, so the call row and the span share them. Never throws.
   */
  public static LlmCall begin(Target target, Function<String, String> requestHeader, byte[] body,
      TraceContext trace, String traceId, String spanId) {
    if (target == null) {
      return null;
    }
    try {
      return begin(target, requestHeader, body, LlmContext.captureOrigin(trace), traceId, spanId);
    } catch (RuntimeException ex) {
      return null;
    }
  }

  /**
   * What made a call that starts later on another thread, captured on the caller's thread (the
   * AWS SDK's {@code beforeExecution}); pass it to {@link #beginFrom}.
   */
  public static Object origin() {
    try {
      return LlmContext.captureOrigin(null);
    } catch (RuntimeException ex) {
      return null;
    }
  }

  /** {@link #begin} with an origin captured earlier by {@link #origin()} (null: captured now). */
  public static LlmCall beginFrom(Target target, Function<String, String> requestHeader, byte[] body,
      Object origin, String traceId, String spanId) {
    if (target == null) {
      return null;
    }
    try {
      LlmContext.Origin captured = origin instanceof LlmContext.Origin o ? o : LlmContext.captureOrigin(null);
      return begin(target, requestHeader, body, captured, traceId, spanId);
    } catch (RuntimeException ex) {
      return null;
    }
  }

  private static LlmCall begin(Target target, Function<String, String> requestHeader, byte[] body,
      LlmContext.Origin origin, String traceId, String spanId) {
    LlmProviders.RequestInfo info = LlmProviders.parseRequest(target, body);
    LlmCall call = new LlmCall(target, info, traceId, spanId, attempt(requestHeader), origin);
    call.contentRequest(body);
    return call;
  }

  /**
   * True when {@code call} captures its prompt and reply ({@code captureLlmContent}): a client
   * that does not read the request body otherwise (the AWS SDK) reads it for {@link
   * #contentRequest}.
   */
  public static boolean capturesContent(LlmCall call) {
    return call != null && call.capturesContent();
  }

  /** The request body of {@code call} for content capture only (model, stream flag and estimates unchanged). */
  public static void contentRequest(LlmCall call, byte[] body) {
    if (call != null) {
      call.contentRequest(body);
    }
  }

  /** The retry attempt: Stainless SDKs' {@code x-stainless-retry-count}, the AWS SDK's {@code amz-sdk-request: attempt=N}. */
  static int attempt(Function<String, String> requestHeader) {
    if (requestHeader == null) {
      return 1;
    }
    try {
      String retry = requestHeader.apply("x-stainless-retry-count");
      if (retry != null && !retry.isBlank()) {
        return Integer.parseInt(retry.trim()) + 1;
      }
      String aws = requestHeader.apply("amz-sdk-request");
      if (aws != null) {
        for (String part : aws.split(";")) {
          String[] kv = part.trim().split("=", 2);
          if (kv.length == 2 && kv[0].trim().equals("attempt")) {
            return Math.max(Integer.parseInt(kv[1].trim()), 1);
          }
        }
      }
    } catch (RuntimeException ex) {
      // not a number: first attempt
    }
    return 1;
  }

  /** The size of a request body that is not read, for the input estimate of a stream without usage. */
  public static void requestSize(LlmCall call, long bytes) {
    if (call != null) {
      call.requestSize(bytes);
    }
  }

  /** Sets the request body of a call started without it (WebClient). */
  public static void requestBody(LlmCall call, byte[] body) {
    if (call != null) {
      call.requestBody(body);
    }
  }

  /**
   * Turns nested clients' LLM capture off on this thread until the scope closes: this thread
   * already captures the call (a RestClient over a wrapped {@code java.net.http.HttpClient}).
   */
  public static Capturing capturing() {
    Boolean previous = CAPTURING.get();
    CAPTURING.set(Boolean.TRUE);
    return new Capturing(previous);
  }

  /** Restores the nested-capture flag. */
  public static final class Capturing implements AutoCloseable {
    private final Boolean previous;

    private Capturing(Boolean previous) {
      this.previous = previous;
    }

    @Override
    public void close() {
      if (previous == null) {
        CAPTURING.remove();
      } else {
        CAPTURING.set(previous);
      }
    }
  }

  /**
   * Finishes {@code call} as {@code not_consumed} once {@code owner} (the response object the app
   * holds) is garbage-collected without the call having finished.
   */
  public static void finishWhenUnreachable(Object owner, LlmCall call) {
    if (owner == null || call == null) {
      return;
    }
    try {
      CLEANER.register(owner, call::notConsumed);
    } catch (RuntimeException ex) {
      // no cleaner: an unread response is not recorded
    }
  }

  /**
   * The response body as the app reads it: every byte read is fed to {@code call}, the end of the
   * stream completes it, and a close before the end aborts it. {@code owner} is kept reachable
   * while the stream is (see {@link #finishWhenUnreachable}).
   */
  public static InputStream tee(InputStream in, LlmCall call, Object owner) {
    if (in == null || call == null) {
      return in;
    }
    return new TeeInputStream(in, call, owner);
  }

  /** Lazily wraps a body supplier once: {@link #tee} over {@code body.get()}. */
  public static Supplier<InputStream> teeOnce(Supplier<InputStream> body, LlmCall call, Object owner) {
    return new Supplier<>() {
      private InputStream wrapped;

      @Override
      public synchronized InputStream get() {
        if (wrapped == null) {
          wrapped = tee(body.get(), call, owner);
        }
        return wrapped;
      }
    };
  }

  private static final class TeeInputStream extends FilterInputStream {
    private final LlmCall call;
    @SuppressWarnings({"unused", "FieldCanBeLocal"})
    private final Object owner;

    TeeInputStream(InputStream in, LlmCall call, Object owner) {
      super(in);
      this.call = call;
      this.owner = owner;
    }

    @Override
    public int read() throws IOException {
      int b;
      try {
        b = super.read();
      } catch (IOException | RuntimeException ex) {
        call.fail(ex);
        throw ex;
      }
      if (b < 0) {
        call.complete();
      } else {
        call.feed(new byte[] {(byte) b}, 0, 1);
      }
      return b;
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
      int n;
      try {
        n = super.read(buffer, offset, length);
      } catch (IOException | RuntimeException ex) {
        call.fail(ex);
        throw ex;
      }
      if (n < 0) {
        call.complete();
      } else if (n > 0) {
        call.feed(buffer, offset, n);
      }
      return n;
    }

    @Override
    public long skip(long n) throws IOException {
      // Skipped bytes are read through, so a skip cannot hide the usage.
      byte[] scratch = new byte[(int) Math.min(Math.max(n, 0), 8192)];
      long left = n;
      while (left > 0) {
        int read = read(scratch, 0, (int) Math.min(scratch.length, left));
        if (read < 0) {
          break;
        }
        left -= read;
      }
      return n - Math.max(left, 0);
    }

    @Override
    public boolean markSupported() {
      return false;
    }

    @Override
    public void close() throws IOException {
      try {
        super.close();
      } finally {
        call.abort();
      }
    }
  }
}
