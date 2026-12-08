package ai.apilens;

import ai.apilens.internal.Strings;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Current request trace identifiers. */
public final class TraceContext {
  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Pattern TRACEPARENT =
      Pattern.compile("^[\\da-fA-F]{2}-([\\da-fA-F]{32})-([\\da-fA-F]{16})-[\\da-fA-F]{2}(?:-.*)?$");
  private static final ThreadLocal<TraceContext> CURRENT = new ThreadLocal<>();
  /**
   * Child spans (outbound HTTP, database) kept per request. Spans past it are not sent; for a
   * kept request they are counted as {@code span_cap} drops (D8).
   */
  public static final int MAX_CHILD_SPANS = 2000;

  private final String traceId;
  private final String spanId;
  private final String parentSpanId;
  // Child spans (outbound HTTP calls) finished while the request's sampling verdict is pending.
  // The server filter releases them once it knows whether the request is kept.
  private final Object childLock = new Object();
  private List<SpanRecord> heldChildSpans = new ArrayList<>();
  private Consumer<SpanRecord> childSink;
  private LongConsumer capDropSink;
  private boolean childrenReleased;
  private int childSpanCount;
  private long cappedChildSpans;
  // LLM calls of this request, held until the request is captured (ai.apilens.llm).
  private volatile Object llmState;
  // What the request called, per dependency; created on the first call.
  private volatile DepSummary deps;
  // The rate this trace is sampled at, as passed on in tracestate, and whether this request's
  // detail was kept at request start (the outgoing traceparent flag). A trace no framework
  // filter decided on counts as kept at rate 1.
  private volatile double sampleRate = 1.0;
  private volatile boolean sampled = true;
  private static final Pattern RATE = Pattern.compile("^(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?$");
  private static final String TRACESTATE_KEY = "apilens";

  private TraceContext(String traceId, String spanId, String parentSpanId) {
    this.traceId = traceId;
    this.spanId = spanId;
    this.parentSpanId = parentSpanId;
  }

  public static TraceContext begin(String traceparent) {
    Matcher matcher = TRACEPARENT.matcher(Strings.clean(traceparent));
    if (matcher.matches()) {
      return new TraceContext(
          matcher.group(1).toLowerCase(Locale.ROOT),
          randomHex(8),
          matcher.group(2).toLowerCase(Locale.ROOT));
    }
    return new TraceContext(randomHex(16), randomHex(8), "");
  }

  public static TraceContext current() {
    TraceContext value = CURRENT.get();
    return value == null ? new TraceContext("", "", "") : value;
  }

  public Scope makeCurrent() {
    TraceContext previous = CURRENT.get();
    CURRENT.set(this);
    return new Scope(previous);
  }

  public String traceId() {
    return traceId;
  }

  public String spanId() {
    return spanId;
  }

  public String parentSpanId() {
    return parentSpanId;
  }

  public String traceparent() {
    if (traceId.isEmpty() || spanId.isEmpty()) {
      return "";
    }
    return "00-" + traceId + "-" + spanId + (sampled ? "-01" : "-00");
  }

  /**
   * Sets how this trace is sampled (ADR 0018). The framework filters call it once the request
   * stage has decided.
   *
   * @param sampleRate the trace's rate: the root rate received in {@code tracestate}, else the
   *     local {@code sampleRate}. It is what {@link #tracestate} passes on; a remote cap is not
   *     part of it.
   * @param sampled whether this request's detail was kept at request start; the flag of the
   *     outgoing {@code traceparent}
   */
  public void sampling(double sampleRate, boolean sampled) {
    this.sampleRate = sampleRate;
    this.sampled = sampled;
  }

  /** The rate this trace is sampled at, as passed on to the services this request calls. */
  public double sampleRate() {
    return sampleRate;
  }

  /** Whether this request's detail was kept at request start. */
  public boolean sampled() {
    return sampled;
  }

  /**
   * The {@code tracestate} header to send with {@link #traceparent()}: {@code
   * apilens=r:<rate>} first, then the other members of {@code existing} in their order. Empty
   * outside a request.
   */
  public String tracestate(String existing) {
    if (traceId.isEmpty() || spanId.isEmpty()) {
      return "";
    }
    return buildTracestate(sampleRate, existing);
  }

  /**
   * The root sample rate in a {@code tracestate} header: the value of its {@code apilens=r:<rate>}
   * member, or {@code null} when there is none or the rate is not a finite number in {@code [0,
   * 1]}.
   */
  public static Double parseTracestateRate(String tracestate) {
    if (tracestate == null || tracestate.isEmpty()) {
      return null;
    }
    for (String raw : tracestate.split(",")) {
      String member = raw.trim();
      int eq = member.indexOf('=');
      if (eq < 0 || !member.substring(0, eq).equals(TRACESTATE_KEY)) {
        continue;
      }
      String value = member.substring(eq + 1);
      if (!value.startsWith("r:")) {
        return null;
      }
      String number = value.substring(2);
      if (!RATE.matcher(number).matches()) {
        return null;
      }
      double rate;
      try {
        rate = Double.parseDouble(number);
      } catch (NumberFormatException ex) {
        return null;
      }
      return rate >= 0.0 && rate <= 1.0 ? rate : null;
    }
    return null;
  }

  /**
   * A {@code tracestate} header carrying {@code rate}: {@code apilens=r:<rate>} first, any {@code
   * apilens} member of {@code existing} replaced, its other members kept in order.
   */
  public static String buildTracestate(double rate, String existing) {
    StringBuilder out = new StringBuilder(TRACESTATE_KEY).append("=r:").append(formatRate(rate));
    if (existing != null) {
      for (String raw : existing.split(",")) {
        String member = raw.trim();
        if (member.isEmpty()) {
          continue;
        }
        int eq = member.indexOf('=');
        String key = eq < 0 ? member : member.substring(0, eq);
        if (!key.equals(TRACESTATE_KEY)) {
          out.append(',').append(member);
        }
      }
    }
    return out.toString();
  }

  /** At most 6 decimals, no trailing zeros or dot, never an exponent. */
  static String formatRate(double rate) {
    if (!(rate > 0.0)) {
      return "0";
    }
    if (rate >= 1.0) {
      return "1";
    }
    BigDecimal rounded = BigDecimal.valueOf(rate).setScale(6, RoundingMode.HALF_UP);
    return rounded.signum() == 0 ? "0" : rounded.stripTrailingZeros().toPlainString();
  }

  /** A fresh random 16-hex-char span id, for a child span of this trace. */
  public static String newSpanId() {
    return randomHex(8);
  }

  /**
   * Records a finished child span of this request. Until the server filter calls {@link
   * #releaseChildSpans}, the span is held, because a request's spans are kept or dropped with it
   * (a sampled-out request that fails is still kept, D1). A span finishing after the release
   * follows the verdict. Spans past {@link #MAX_CHILD_SPANS} are not kept, only counted.
   */
  public void recordChildSpan(SpanRecord span) {
    if (span == null || traceId.isEmpty()) {
      return;
    }
    Consumer<SpanRecord> sink = null;
    LongConsumer capSink = null;
    synchronized (childLock) {
      if (childSpanCount >= MAX_CHILD_SPANS) {
        if (!childrenReleased) {
          cappedChildSpans++;
          return;
        }
        capSink = capDropSink;
      } else {
        childSpanCount++;
        if (!childrenReleased) {
          heldChildSpans.add(span);
          return;
        }
        sink = childSink;
      }
    }
    if (sink != null) {
      sink.accept(span);
    } else if (capSink != null) {
      capSink.accept(1);
    }
  }

  /**
   * Sends the held child spans to {@code sink} when {@code keep}, or discards them. Spans recorded
   * afterwards follow the same verdict. Only the first call has an effect.
   */
  public void releaseChildSpans(boolean keep, Consumer<SpanRecord> sink) {
    releaseChildSpans(keep, sink, null);
  }

  /**
   * Same as {@link #releaseChildSpans(boolean, Consumer)}; when {@code keep}, {@code capDrops}
   * is told how many child spans went over {@link #MAX_CHILD_SPANS}, now and afterwards. Spans
   * of a request that is not kept are not drops.
   */
  public void releaseChildSpans(boolean keep, Consumer<SpanRecord> sink, LongConsumer capDrops) {
    List<SpanRecord> held;
    long capped;
    synchronized (childLock) {
      if (childrenReleased) {
        return;
      }
      childrenReleased = true;
      childSink = keep ? sink : null;
      capDropSink = keep ? capDrops : null;
      held = heldChildSpans;
      heldChildSpans = List.of();
      capped = cappedChildSpans;
      cappedChildSpans = 0;
    }
    if (keep && sink != null) {
      held.forEach(sink);
    }
    if (keep && capDrops != null && capped > 0) {
      capDrops.accept(capped);
    }
  }

  /**
   * Counts one database or outbound HTTP call against this request's dependency summary ({@link
   * DepSummary}), whatever the sampling verdict. Does nothing outside a request.
   */
  public void recordDependency(
      String kind, String system, String target, String operation, double durationMs, boolean error) {
    if (traceId.isEmpty()) {
      return;
    }
    DepSummary summary = deps;
    if (summary == null) {
      synchronized (childLock) {
        summary = deps;
        if (summary == null) {
          summary = deps = new DepSummary();
        }
      }
    }
    summary.add(kind, system, target, operation, durationMs, error);
  }

  /** This request's dependency groups as sent in {@code deps}; empty when it made no calls. */
  public List<Map<String, Object>> dependencies() {
    DepSummary summary = deps;
    return summary == null ? List.of() : summary.toWire();
  }

  /** Internal to {@code ai.apilens.llm}: this request's LLM call state, or {@code null}. */
  public Object llmState() {
    return llmState;
  }

  /** Internal to {@code ai.apilens.llm}: sets this request's LLM call state. */
  public void llmState(Object state) {
    this.llmState = state;
  }

  public static String currentTraceId() {
    return current().traceId();
  }

  public static String currentSpanId() {
    return current().spanId();
  }

  public static String currentTraceparent() {
    return current().traceparent();
  }

  private static String randomHex(int bytes) {
    byte[] data = new byte[bytes];
    String value;
    do {
      RANDOM.nextBytes(data);
      StringBuilder out = new StringBuilder(bytes * 2);
      for (byte b : data) {
        out.append(String.format("%02x", b));
      }
      value = out.toString();
    } while (value.chars().allMatch(ch -> ch == '0'));
    return value;
  }

  public static final class Scope implements AutoCloseable {
    private final TraceContext previous;
    private boolean closed;

    private Scope(TraceContext previous) {
      this.previous = previous;
    }

    @Override
    public void close() {
      if (closed) {
        return;
      }
      closed = true;
      if (previous == null) {
        CURRENT.remove();
      } else {
        CURRENT.set(previous);
      }
    }
  }
}
