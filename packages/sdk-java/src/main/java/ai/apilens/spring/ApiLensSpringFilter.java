package ai.apilens.spring;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensConsumer;
import ai.apilens.ApiLensConsumers;
import ai.apilens.IpPrivacy;
import ai.apilens.LogRecord;
import ai.apilens.PathTemplates;
import ai.apilens.Redactor;
import ai.apilens.RemotePolicy;
import ai.apilens.RequestExcluder;
import ai.apilens.RequestInfo;
import ai.apilens.RequestRecord;
import ai.apilens.ResponseInfo;
import ai.apilens.SampleResponseInfo;
import ai.apilens.Sampler;
import ai.apilens.SlowTracker;
import ai.apilens.SpanRecord;
import ai.apilens.TraceContext;
import ai.apilens.internal.ExceptionInfo;
import ai.apilens.internal.Strings;
import ai.apilens.llm.LlmContext;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.BiFunction;
import java.util.function.DoubleSupplier;
import java.util.logging.Level;
import java.util.logging.Logger;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.ContentCachingRequestWrapper;
import org.springframework.web.util.ContentCachingResponseWrapper;

/** Spring MVC servlet filter for automatic request, span, and error-log capture. */
public class ApiLensSpringFilter extends OncePerRequestFilter {
  private static final Logger LOGGER = Logger.getLogger("apilens");
  private static final String BEST_MATCHING_PATTERN_ATTRIBUTE =
      "org.springframework.web.servlet.HandlerMapping.bestMatchingPattern";
  /**
   * Request attribute holding a handler exception that Spring MVC resolved into a response
   * ({@code @ExceptionHandler}, {@code @ControllerAdvice}, {@code @ResponseStatus}...), so it
   * never reached this filter. {@link ApiLensHandlerExceptionResolver} sets it.
   */
  public static final String EXCEPTION_ATTRIBUTE = ApiLensSpringFilter.class.getName() + ".exception";

  private final ApiLensClient client;
  private final ApiLensSpringOptions options;
  private final ApiLensConsumerResolver consumerResolver;
  private final Redactor redactor;
  private final RequestExcluder excluder;
  private final Sampler sampler;
  // Recent latency per endpoint: a slow request keeps its spans (keepSlowTraces).
  private final SlowTracker slowTracker = new SlowTracker();

  public ApiLensSpringFilter(ApiLensClient client, ApiLensSpringOptions options) {
    this(client, options, null);
  }

  public ApiLensSpringFilter(
      ApiLensClient client,
      ApiLensSpringOptions options,
      ApiLensConsumerResolver consumerResolver) {
    this(client, options, consumerResolver, null);
  }

  /**
   * {@code random} is no longer used: sampling is deterministic in the trace id (ADR 0018). Kept
   * for callers in this package.
   */
  ApiLensSpringFilter(
      ApiLensClient client,
      ApiLensSpringOptions options,
      ApiLensConsumerResolver consumerResolver,
      DoubleSupplier random) {
    this.client = client;
    this.options = options == null ? ApiLensSpringOptions.builder().build() : options;
    this.consumerResolver = consumerResolver;
    this.redactor = new Redactor(
        this.options.redactQueryParams(),
        this.options.redactHeaders(),
        this.options.redactBodyFields());
    this.excluder = new RequestExcluder(
        this.options.excludePaths(),
        this.options.excludeUserAgents(),
        this.options.defaultExclusions(),
        true);
    this.sampler = new Sampler(
        this.options.sampleRate(),
        this.options.sampleOnRequest(),
        this.options.sampleOnResponse());
    if (client != null && this.options.enabled()) {
      // Heartbeats go out for the environment this filter records under.
      client.registerApp(client.config().appId(), this.options.environment());
    }
  }

  /** Options this filter captures with (the metadata report describes them). */
  ApiLensSpringOptions options() {
    return options;
  }

  /** Exclusions this filter applies (the metadata report lists their patterns). */
  RequestExcluder excluder() {
    return excluder;
  }

  /**
   * Excluded requests (built-in health/probe/static defaults, {@code excludePaths},
   * {@code excludeUserAgents}) bypass the filter entirely: no wrapping, no body
   * buffering, no record, span or log. So does every request while the app's remote
   * policy has capture disabled.
   */
  @Override
  protected boolean shouldNotFilter(HttpServletRequest request) {
    return !options.enabled()
        || !client.isEnabled()
        || !client.remotePolicy().enabled()
        || "OPTIONS".equalsIgnoreCase(request.getMethod())
        || excluder.shouldExclude(request.getRequestURI(), request.getHeader("User-Agent"));
  }

  @Override
  protected void doFilterInternal(
      HttpServletRequest request,
      HttpServletResponse response,
      FilterChain filterChain) throws ServletException, IOException {
    // The remote policy is read once, so one request is captured under one policy. It can only
    // narrow the local options (see RemotePolicy).
    RemotePolicy policy = client.remotePolicy();
    // Sampling runs before any body buffering: a request dropped here is not wrapped, so its
    // body is never copied. The response is still wrapped for the base record's response size.
    // The decision is a function of the trace id and the trace's rate (ADR 0018): the rate the
    // caller's root decided at when it sent one (tracestate apilens=r:), else the local
    // sampleRate. The remote sample rate caps it, as part of the same decision.
    TraceContext trace = TraceContext.begin(request.getHeader("traceparent"));
    Double incomingRate = options.continueTraceSampling()
        ? TraceContext.parseTracestateRate(request.getHeader("tracestate"))
        : null;
    double traceRate = incomingRate != null ? incomingRate : options.sampleRate();
    Sampler.RequestDecision sampling =
        sampler.onRequest(() -> requestInfo(request), trace.traceId(), traceRate, policy.sampleRate());
    // What outbound calls pass on: the trace's rate, and whether detail is kept as of now.
    trace.sampling(traceRate, sampling.state() == Sampler.State.IN
        || sampling.state() == Sampler.State.PENDING && Sampler.traceSampled(trace.traceId(), sampling.rate()));
    int maxPayloadBytes = policy.limitPayloadBytes(options.maxPayloadBytes());
    HttpServletRequest requestWrapper = sampling.mayKeep() && policy.captureRequestBody()
        ? wrapRequest(request, maxPayloadBytes)
        : request;
    ContentCachingResponseWrapper responseWrapper = wrapResponse(response);
    Instant startedAt = Instant.now();
    long startedNanos = System.nanoTime();
    int statusCode = 500;
    Exception capturedException = null;
    Error capturedError = null;

    // LLM calls made during the request are held until it is captured, then stamped with its
    // endpoint and consumer.
    LlmContext.beginRequest(trace, sampling.mayKeep());
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      try {
        filterChain.doFilter(requestWrapper, responseWrapper);
        statusCode = responseWrapper.getStatus();
      } catch (IOException | ServletException | RuntimeException ex) {
        capturedException = ex;
        throw ex;
      } catch (Error error) {
        capturedError = error;
        throw error;
      } finally {
        // Set by capture() once the endpoint and consumer are known; still null if it failed.
        java.util.concurrent.atomic.AtomicReference<Runnable> llmStamp = new java.util.concurrent.atomic.AtomicReference<>();
        try {
          Throwable resolvedException = capturedException == null && capturedError == null
              ? resolvedException(requestWrapper)
              : null;
          capture(requestWrapper, responseWrapper, sampling, policy, startedAt, startedNanos, statusCode,
              trace, capturedException, capturedError, resolvedException, llmStamp);
        } catch (Exception ex) {
          LOGGER.log(Level.WARNING, "Error while logging request in API Lens Spring filter", ex);
        } finally {
          // Whether or not capture() succeeded: the held LLM calls are stamped (or, if it failed,
          // sent unattributed) now, or when an async request really ends.
          finishLlmCalls(requestWrapper, trace, llmStamp.get());
          ApiLensConsumers.clear();
          responseWrapper.copyBodyToResponse();
        }
      }
    }
  }

  private static boolean asyncStarted(HttpServletRequest request) {
    try {
      return request.isAsyncStarted();
    } catch (RuntimeException ex) {
      return false;
    }
  }

  /**
   * Finishes the request's LLM calls: {@code stamp} gives them the endpoint and consumer (null when
   * capture failed, and they go out unattributed), then the request ends. Now, or for an async
   * request (SseEmitter, StreamingResponseBody, Callable, DeferredResult) when it really ends
   * (completed, timed out or failed), so calls made while it is still running are the request's,
   * not "after response". Never throws.
   */
  private void finishLlmCalls(HttpServletRequest request, TraceContext trace, Runnable stamp) {
    Runnable finish = () -> {
      try {
        if (stamp != null) {
          stamp.run();
        }
      } finally {
        LlmContext.endRequest(trace);
      }
    };
    try {
      if (asyncStarted(request)) {
        request.getAsyncContext().addListener(new jakarta.servlet.AsyncListener() {
          @Override
          public void onComplete(jakarta.servlet.AsyncEvent event) {
            finish.run();
          }

          @Override
          public void onTimeout(jakarta.servlet.AsyncEvent event) {
            finish.run();
          }

          @Override
          public void onError(jakarta.servlet.AsyncEvent event) {
            finish.run();
          }

          @Override
          public void onStartAsync(jakarta.servlet.AsyncEvent event) {
            // A re-started async cycle drops its listeners: stay registered.
            event.getAsyncContext().addListener(this);
          }
        });
        return;
      }
    } catch (RuntimeException ex) {
      // no async context after all: finish now
    }
    try {
      finish.run();
    } catch (RuntimeException ex) {
      LOGGER.log(Level.FINE, "API Lens could not finish the request's LLM calls", ex);
    }
  }

  private static Throwable resolvedException(HttpServletRequest request) {
    Object value = request.getAttribute(EXCEPTION_ATTRIBUTE);
    return value instanceof Throwable throwable ? throwable : null;
  }

  private ContentCachingRequestWrapper wrapRequest(HttpServletRequest request, int maxPayloadBytes) {
    if (request instanceof ContentCachingRequestWrapper wrapper) {
      return wrapper;
    }
    return new ContentCachingRequestWrapper(request, maxPayloadBytes);
  }

  private ContentCachingResponseWrapper wrapResponse(HttpServletResponse response) {
    if (response instanceof ContentCachingResponseWrapper wrapper) {
      return wrapper;
    }
    return new ContentCachingResponseWrapper(response);
  }

  private void capture(
      HttpServletRequest request,
      ContentCachingResponseWrapper response,
      Sampler.RequestDecision sampling,
      RemotePolicy policy,
      Instant startedAt,
      long startedNanos,
      int statusCode,
      TraceContext trace,
      Exception capturedException,
      Error capturedError,
      Throwable resolvedException,
      java.util.concurrent.atomic.AtomicReference<Runnable> llmStamp) {
    String method = Strings.firstNonBlank(request.getMethod(), "GET").toUpperCase();
    String rawRequestPath = Strings.normalizePath(request.getRequestURI());
    String rawPath = rawRequestPath;
    if (!Strings.isBlank(request.getQueryString())) {
      rawPath = rawRequestPath + "?" + redactor.redactQuery(request.getQueryString());
    }
    String routeTemplate = routeTemplate(request);
    String endpointPath = PathTemplates.resolveEndpointPath(routeTemplate, rawRequestPath, options.parametrizePaths());
    int finalStatusCode = statusCode <= 0 ? response.getStatus() : statusCode;
    double elapsedMs = Math.max((System.nanoTime() - startedNanos) / 1_000_000.0, 0.0);
    ApiLensConsumer consumer = resolveConsumer(request, response);
    // LLM calls are never sampled: they carry the endpoint and consumer whatever the verdict.
    // Their content (opt-in prompts and replies) follows it: false until the verdict is known.
    java.util.concurrent.atomic.AtomicBoolean llmContent = new java.util.concurrent.atomic.AtomicBoolean();
    llmStamp.set(() -> LlmContext.stampRequest(client, trace, method, endpointPath, client.config().appId(),
        options.environment(), consumer, llmContent.get()));
    boolean isError = capturedException != null || capturedError != null || finalStatusCode >= 500;
    // A handler exception an @ExceptionHandler / @ControllerAdvice turned into a response counts
    // as thrown: the request is always kept, like one whose exception reached the filter.
    boolean threw = isError || resolvedException != null;
    // Sampled out: the base record is still sent (sampled=false) so metrics stay exact, but
    // without headers, bodies or span. The trace context was still made current.
    // The remote sample rate already capped the rate the trace was decided at, so it only ever
    // drops more.
    // Errors are never sampled (D1): a request that threw or answered 5xx is always kept, even
    // at sampleRate 0 or when a sampling callback drops it. Remote enabled=false still wins,
    // because shouldNotFilter bypasses the filter entirely.
    Sampler.Verdict verdict = threw
        ? new Sampler.Verdict(Sampler.Outcome.KEPT, 1.0)
        : sampler.verdict(sampling, () -> new SampleResponseInfo(
            requestInfo(request), endpointPath, finalStatusCode, elapsedMs, consumer, sampling.callback()));
    Sampler.Outcome outcome = verdict.outcome();
    boolean sampled = outcome == Sampler.Outcome.KEPT;
    llmContent.set(sampled);
    int maxPayloadBytes = policy.limitPayloadBytes(options.maxPayloadBytes());
    boolean captureHeaders = sampled && options.captureHeaders() && policy.captureHeaders();

    String requestPayload = "";
    String responsePayload = "";
    if (sampled && options.capturePayloads() && maxPayloadBytes > 0) {
      // Content-type aware: JSON / text / form-encoded bodies go through the mask callback and
      // then the regex masking; anything else is stored as "[<content-type>, N bytes omitted]".
      RequestInfo requestInfo = new RequestInfo(
          method, rawRequestPath, rawPath, lowerHeaders(requestHeaders(request)));
      if (options.logRequestBody() && policy.captureRequestBody()
          && request instanceof ContentCachingRequestWrapper cached) {
        String contentType = Strings.clean(request.getContentType());
        requestPayload = capturedPayload(
            cached.getContentAsByteArray(), contentType, requestSize(request),
            options.maskRequestBody(), requestInfo, maxPayloadBytes);
      }
      if (options.logResponseBody() && policy.captureResponseBody()) {
        String contentType = Strings.clean(response.getContentType());
        ResponseInfo responseInfo = new ResponseInfo(
            requestInfo, finalStatusCode, lowerHeaders(responseHeaders(response)));
        responsePayload = capturedPayload(
            response.getContentAsByteArray(), contentType, responseSize(response),
            options.maskResponseBody(), responseInfo, maxPayloadBytes);
      }
    }

    client.capture(RequestRecord.builder()
        .timestamp(startedAt)
        .environment(options.environment())
        .method(method)
        .path(endpointPath)
        .rawPath(rawPath)
        .statusCode(finalStatusCode)
        .responseTimeMs(elapsedMs)
        .projectSlug(client.config().projectSlug())
        .appId(client.config().appId())
        .requestSize(requestSize(request))
        .responseSize(responseSize(response))
        .ipAddress(IpPrivacy.apply(clientIp(request), options.captureIp(), options.anonymizeIp()))
        .userAgent(request.getHeader("User-Agent"))
        .consumer(consumer)
        .requestPayload(requestPayload)
        .responsePayload(responsePayload)
        .requestHeaders(captureHeaders ? redactor.serializeHeaders(requestHeaders(request)) : "")
        .responseHeaders(captureHeaders ? redactor.serializeHeaders(responseHeaders(response)) : "")
        .baseUrl(baseUrl(request))
        .traceId(trace.traceId())
        .spanId(trace.spanId())
        .sampled(sampled)
        .deps(trace.dependencies())
        .build());

    // A request sampling dropped keeps its spans when it was slow (keepSlowTraces): the record
    // above stays sampled=false, without headers or bodies. One sampleOnResponse dropped stays
    // dropped.
    // The remote policy only narrows slow keeping: it can turn it off and raise the 1 s floor.
    boolean slow = slowTracker.observe(method, endpointPath, elapsedMs, policy.slowFloorMs());
    boolean keepSlow = slow && client.config().keepSlowTraces() && policy.keepSlowTraces();
    boolean keepSpans = options.captureSpans()
        && (sampled || keepSlow && outcome != Sampler.Outcome.DROPPED_ON_RESPONSE);
    // The probability that this request's detail was stored (ADR 0018): 1 for a request kept
    // whatever the draw (failed or slow), else the rate the sampler decided at (the trace's rate
    // or a callback's verdict, within the remote cap). Every span of the request carries it.
    double spanSampleRate = threw || keepSlow ? 1.0 : verdict.sampleRate();

    if (keepSpans) {
      client.captureSpan(SpanRecord.builder()
          .timestamp(startedAt)
          .environment(options.environment())
          .traceId(trace.traceId())
          .spanId(trace.spanId())
          .parentSpanId(trace.parentSpanId())
          .name(method + " " + endpointPath)
          .kind("server")
          .serviceName(Strings.firstNonBlank(options.serviceName(), client.config().appId()))
          .durationMs(elapsedMs)
          .status(isError ? "error" : "ok")
          .statusCode(finalStatusCode)
          .projectSlug(client.config().projectSlug())
          .appId(client.config().appId())
          .build()
          .attributedTo(method, endpointPath, consumer)
          .withSampleRate(spanSampleRate));
    }
    // Child spans (outbound HTTP, database) are kept or dropped with the request's server span,
    // each stamped with the request's endpoint and consumer; a kept request's spans past the
    // per-request cap are counted as span_cap drops.
    trace.releaseChildSpans(keepSpans,
        span -> client.captureSpan(
            span.attributedTo(method, endpointPath, consumer).withSampleRate(spanSampleRate)),
        client::countSpanCapDrops);

    // The exception log does not depend on span capture (D2): captureSpans=false turns spans
    // off, never exceptions.
    // A resolved exception is reported with its stack: ERROR when it answered 5xx, WARN below.
    if (threw) {
      Throwable throwable = capturedException != null ? capturedException
          : capturedError != null ? capturedError
          : resolvedException;
      captureErrorLog(throwable, isError ? "ERROR" : "WARN", finalStatusCode, method, endpointPath, trace,
          consumer);
    }
  }

  private void captureErrorLog(
      Throwable throwable,
      String level,
      int statusCode,
      String method,
      String endpointPath,
      TraceContext trace,
      ApiLensConsumer consumer) {
    // Spring MVC wraps the handler's exception in a ServletException; report the handler's own.
    ExceptionInfo exception = ExceptionInfo.of(throwable);
    String message = exception == null
        ? "HTTP " + statusCode + " on " + method + " " + endpointPath
        : exception.summary();
    String payload = exception == null ? "" : exception.payload();

    client.captureLog(LogRecord.builder()
        .timestamp(Instant.now())
        .environment(options.environment())
        .level(level)
        .message(message)
        .loggerName(throwable == null ? "apilens.http" : "apilens.exception")
        .endpointMethod(method)
        .endpointPath(endpointPath)
        .statusCode(statusCode)
        .consumer(consumer)
        .traceId(trace.traceId())
        .spanId(trace.spanId())
        .projectSlug(client.config().projectSlug())
        .appId(client.config().appId())
        .payload(payload)
        .attributes(exception == null ? null : exception.attributes())
        .build());
  }

  private RequestInfo requestInfo(HttpServletRequest request) {
    String method = Strings.firstNonBlank(request.getMethod(), "GET").toUpperCase();
    String rawRequestPath = Strings.normalizePath(request.getRequestURI());
    String rawPath = rawRequestPath;
    if (!Strings.isBlank(request.getQueryString())) {
      rawPath = rawRequestPath + "?" + redactor.redactQuery(request.getQueryString());
    }
    return new RequestInfo(method, rawRequestPath, rawPath, lowerHeaders(requestHeaders(request)));
  }

  private <T> String capturedPayload(
      byte[] body,
      String contentType,
      long declaredSize,
      BiFunction<? super T, byte[], byte[]> masker,
      T info,
      int maxPayloadBytes) {
    if (!Redactor.isCapturableContentType(contentType)) {
      // The body may not have been cached at all (e.g. multipart parsed by the container), so
      // report the larger of the declared and the cached size.
      long size = Math.max(declaredSize, body == null ? 0 : body.length);
      return size > 0 ? Redactor.omittedPlaceholder(contentType, size) : "";
    }
    return redactor.maskBody(body, contentType, masker, info, maxPayloadBytes);
  }

  private static Map<String, String> lowerHeaders(Map<String, Object> headers) {
    Map<String, String> out = new LinkedHashMap<>();
    headers.forEach((name, value) -> {
      String key = Strings.clean(name).toLowerCase(Locale.ROOT);
      if (key.isEmpty()) {
        return;
      }
      String text;
      if (value instanceof Iterable<?> iterable) {
        List<String> parts = new ArrayList<>();
        iterable.forEach(item -> parts.add(String.valueOf(item)));
        text = String.join(", ", parts);
      } else {
        text = String.valueOf(value);
      }
      out.merge(key, text, (a, b) -> a + ", " + b);
    });
    return out;
  }

  private ApiLensConsumer resolveConsumer(HttpServletRequest request, HttpServletResponse response) {
    ApiLensConsumer current = ApiLensConsumers.current().orElse(ApiLensConsumer.empty());
    if (!current.isEmpty()) {
      return current;
    }
    if (consumerResolver == null) {
      return ApiLensConsumer.empty();
    }
    ApiLensConsumer resolved = consumerResolver.resolve(request, response);
    return resolved == null ? ApiLensConsumer.empty() : resolved;
  }

  private String routeTemplate(HttpServletRequest request) {
    Object pattern = request.getAttribute(BEST_MATCHING_PATTERN_ATTRIBUTE);
    return pattern == null ? "" : String.valueOf(pattern);
  }

  private long requestSize(HttpServletRequest request) {
    long value = request.getContentLengthLong();
    return Math.max(value, 0L);
  }

  private long responseSize(ContentCachingResponseWrapper response) {
    String contentLength = response.getHeader("Content-Length");
    if (!Strings.isBlank(contentLength)) {
      try {
        return Math.max(Long.parseLong(contentLength), 0L);
      } catch (NumberFormatException ignored) {
        // Fall through to cached byte count.
      }
    }
    return Math.max(response.getContentSize(), 0);
  }

  private String clientIp(HttpServletRequest request) {
    String forwarded = request.getHeader("X-Forwarded-For");
    if (!Strings.isBlank(forwarded)) {
      return forwarded.split(",", 2)[0].trim();
    }
    String realIp = request.getHeader("X-Real-IP");
    if (!Strings.isBlank(realIp)) {
      return realIp.trim();
    }
    return Strings.clean(request.getRemoteAddr());
  }

  private String baseUrl(HttpServletRequest request) {
    String scheme = firstHeaderPart(request, "X-Forwarded-Proto");
    if (scheme.isEmpty()) {
      scheme = request.getScheme();
    }
    String host = firstHeaderPart(request, "X-Forwarded-Host");
    if (host.isEmpty()) {
      host = request.getHeader("Host");
    }
    if (Strings.isBlank(host)) {
      host = request.getServerName();
      int port = request.getServerPort();
      boolean defaultPort = ("http".equalsIgnoreCase(scheme) && port == 80)
          || ("https".equalsIgnoreCase(scheme) && port == 443);
      if (port > 0 && !defaultPort) {
        host = host + ":" + port;
      }
    }
    return Strings.isBlank(host) ? "" : scheme + "://" + host;
  }

  private String firstHeaderPart(HttpServletRequest request, String name) {
    String value = request.getHeader(name);
    if (Strings.isBlank(value)) {
      return "";
    }
    return value.split(",", 2)[0].trim();
  }

  private Map<String, Object> requestHeaders(HttpServletRequest request) {
    Map<String, Object> headers = new LinkedHashMap<>();
    Enumeration<String> names = request.getHeaderNames();
    if (names == null) {
      return headers;
    }
    while (names.hasMoreElements()) {
      String name = names.nextElement();
      headers.put(name, Collections.list(request.getHeaders(name)));
    }
    return headers;
  }

  private Map<String, Object> responseHeaders(HttpServletResponse response) {
    Map<String, Object> headers = new LinkedHashMap<>();
    for (String name : response.getHeaderNames()) {
      headers.put(name, response.getHeaders(name));
    }
    return headers;
  }
}
