package ai.apilens.llm;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensConsumer;
import ai.apilens.TraceContext;
import ai.apilens.internal.Strings;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Attribution of LLM calls: which request, endpoint, consumer or job made them.
 *
 * <p>A call made during a request is held on the request's {@link TraceContext} until the server
 * filter captures the request ({@link #stampRequest}): only then are the endpoint template and the
 * consumer known, so a consumer set after the LLM call still counts (spec B2). A call that
 * finishes after that is stamped straight away and flagged {@code after_response} (spec B6).
 * Outside a request a call belongs to the current {@link ApiLensLlm#job job} (spec B1), or to what
 * a worker inherited from the request that started it ({@code propagated}), else to nothing.
 *
 * <p>A request keeps at most {@link #MAX_LLM_CALLS_PER_REQUEST} calls; the rest are summed into
 * one overflow row per price key so no tokens are lost (spec D1). A port of the Python SDK's
 * {@code llm/_context.py}.
 */
public final class LlmContext {
  /** Calls kept per request; the rest are folded into overflow rows. */
  public static final int MAX_LLM_CALLS_PER_REQUEST = 500;

  private static volatile Recorder recorder;

  // Job, conversation and agent of this thread (outside a request, or inside a job scope).
  private static final ThreadLocal<Attrs> ATTRS = new ThreadLocal<>();
  // The request trace carried into a worker thread for LLM attribution only (ApiLensExecutors):
  // unlike TraceContext.current() it does not turn the worker's outbound calls into spans of the
  // request or add traceparent to them.
  private static final ThreadLocal<TraceContext> LLM_TRACE = new ThreadLocal<>();

  private LlmContext() {}

  /** Where calls outside a request are sent, and which hosts are LLM providers. */
  record Recorder(ApiLensClient client, String appId, String environment, Map<String, String> hosts) {}

  static void setRecorder(Recorder value) {
    recorder = value;
  }

  static Recorder recorder() {
    return recorder;
  }

  // ---- context set by the app ------------------------------------------------

  /**
   * How long after its request (or job scope) ended a task submitted from it still carries its
   * attribution: a stream read late or a background task is still the request's, a periodic task
   * scheduled from it an hour later is not. Mutable for tests.
   */
  static volatile long carryWindowNanos = java.util.concurrent.TimeUnit.HOURS.toNanos(1);

  /** When a job or propagated scope ended (0: still open). Shared by the scope's attribution. */
  static final class Life {
    volatile long endedNanos;

    boolean expired(long now) {
      long ended = endedNanos;
      return ended != 0 && now - ended > carryWindowNanos;
    }
  }

  /** The thread's attribution inside a job or propagated scope: immutable, replaced as a whole. */
  record Attrs(String job, String conversation, String agent, Map<String, String> propagated, Life life) {
    static final Attrs EMPTY = new Attrs("", "", "", null, null);

    boolean isEmpty() {
      return job.isEmpty() && conversation.isEmpty() && agent.isEmpty() && propagated == null;
    }
  }

  static Attrs attrs() {
    Attrs value = ATTRS.get();
    return value == null ? Attrs.EMPTY : value;
  }

  static void setAttrs(Attrs value) {
    if (value == null || value.isEmpty()) {
      ATTRS.remove();
    } else {
      ATTRS.set(value);
    }
  }

  /** Restores what a scope replaced; only the first close has an effect. */
  public static final class Scope implements AutoCloseable {
    private final Attrs previousAttrs;
    private final TraceContext previousTrace;
    private final boolean restoreTrace;
    private final Life life;
    private boolean closed;

    private Scope(Attrs previousAttrs, TraceContext previousTrace, boolean restoreTrace, Life life) {
      this.previousAttrs = previousAttrs;
      this.previousTrace = previousTrace;
      this.restoreTrace = restoreTrace;
      this.life = life;
    }

    @Override
    public void close() {
      if (closed) {
        return;
      }
      closed = true;
      if (life != null) {
        life.endedNanos = Math.max(System.nanoTime(), 1);
      }
      setAttrs(previousAttrs);
      if (restoreTrace) {
        if (previousTrace == null) {
          LLM_TRACE.remove();
        } else {
          LLM_TRACE.set(previousTrace);
        }
      }
    }
  }

  static Scope job(String name) {
    Attrs previous = ATTRS.get();
    Attrs current = attrs();
    Life life = new Life();
    setAttrs(new Attrs(clip(name, 256), current.conversation(), current.agent(), current.propagated(), life));
    return new Scope(previous, null, false, life);
  }

  /**
   * In a request: the request's conversation. Inside a job (or propagated) scope: the scope's,
   * until it closes. Anywhere else nothing: a value on a bare pooled thread or event loop would
   * stick to unrelated later calls.
   */
  static void setConversation(TraceContext trace, String id) {
    String value = clip(id, 256);
    State state = requestState(trace);
    if (state != null) {
      synchronized (state) {
        state.conversation = value;
      }
      return;
    }
    Attrs current = ATTRS.get();
    if (current != null && current.life() != null) {
      setAttrs(new Attrs(current.job(), value, current.agent(), current.propagated(), current.life()));
    }
  }

  /** Like {@link #setConversation}: the request's, the scope's, or nothing. */
  static void setAgent(TraceContext trace, String name) {
    String value = clip(name, 128);
    State state = requestState(trace);
    if (state != null) {
      synchronized (state) {
        state.agent = value;
      }
      return;
    }
    Attrs current = ATTRS.get();
    if (current != null && current.life() != null) {
      setAttrs(new Attrs(current.job(), current.conversation(), value, current.propagated(), current.life()));
    }
  }

  /** Runs with the attribution a worker carried over (integrations: a queue consumer). */
  static Scope propagated(Map<String, String> carried) {
    Attrs previous = ATTRS.get();
    Attrs current = attrs();
    Life life = new Life();
    setAttrs(new Attrs(current.job(), current.conversation(), current.agent(),
        carried == null || carried.isEmpty() ? null : Map.copyOf(carried), life));
    return new Scope(previous, null, false, life);
  }

  private static String clip(String value, int max) {
    String clean = Strings.clean(value);
    return clean.length() > max ? clean.substring(0, max) : clean;
  }

  // ---- executor propagation (spec B3) -----------------------------------------

  /** What a task submitted from here carries: the request trace (for LLM attribution only) and the thread's attribution. */
  record Snapshot(TraceContext trace, Attrs attrs) {
    boolean isEmpty() {
      return trace == null && (attrs == null || attrs.isEmpty());
    }
  }

  static Snapshot snapshot() {
    TraceContext trace = requestTrace(null);
    // Only a request the SDK captures is carried; a bare trace attributes nothing.
    if (trace != null && !(trace.llmState() instanceof State)) {
      trace = null;
    }
    return new Snapshot(trace, ATTRS.get());
  }

  /**
   * Makes {@code snapshot} current on this thread until the scope closes, which restores the
   * thread as it was (also what the task itself left behind, such as an unclosed job). A request
   * or scope that ended more than {@link #carryWindowNanos} ago is no longer carried: a periodic
   * task does not keep its request forever.
   */
  static Scope enter(Snapshot snapshot) {
    Attrs previousAttrs = ATTRS.get();
    TraceContext previousTrace = LLM_TRACE.get();
    long now = System.nanoTime();
    Attrs attrs = snapshot.attrs();
    if (attrs != null && attrs.life() != null && attrs.life().expired(now)) {
      attrs = null;
    }
    TraceContext trace = snapshot.trace();
    if (trace != null && trace.llmState() instanceof State state && state.expired(now)) {
      trace = null;
    }
    setAttrs(attrs);
    if (trace == null) {
      LLM_TRACE.remove();
    } else {
      LLM_TRACE.set(trace);
    }
    return new Scope(previousAttrs, previousTrace, true, null);
  }

  // ---- origin ------------------------------------------------------------------

  /**
   * Where a call started: its request trace and attribution context, captured when the call
   * begins so a call finished elsewhere (a stream read later, on another thread) is still
   * attributed to what made it.
   */
  record Origin(TraceContext trace, String job, String conversation, String agent, Map<String, String> propagated) {}

  /** The origin of a call starting now; {@code explicit} is the request trace a reactive caller knows (may be null). */
  static Origin captureOrigin(TraceContext explicit) {
    TraceContext trace = requestTrace(explicit);
    Attrs a = attrs();
    String conversation = a.conversation();
    String agent = a.agent();
    State state = trace == null ? null : (State) trace.llmState();
    if (state != null) {
      synchronized (state) {
        conversation = state.conversation.isEmpty() ? conversation : state.conversation;
        agent = state.agent.isEmpty() ? agent : state.agent;
      }
    }
    return new Origin(trace, a.job(), conversation, agent, a.propagated());
  }

  /** The request trace of a call starting now: the explicit one, the thread's, or one an executor carried. */
  static TraceContext requestTrace(TraceContext explicit) {
    if (explicit != null && !explicit.traceId().isEmpty()) {
      return explicit;
    }
    TraceContext current = TraceContext.current();
    if (!current.traceId().isEmpty()) {
      return current;
    }
    return LLM_TRACE.get();
  }

  private static State requestState(TraceContext explicit) {
    TraceContext trace = requestTrace(explicit);
    return trace == null || !(trace.llmState() instanceof State state) ? null : state;
  }

  // ---- per-request buffer ------------------------------------------------------

  /** A request's held calls; guarded by its own monitor. */
  static final class State {
    final List<Held> held = new ArrayList<>();
    int count;
    // price key -> summed overflow record and the origin of its first call.
    final Map<List<Object>, Held> overflow = new LinkedHashMap<>();
    // Overflow keys whose folded calls mixed a gateway cost with none.
    final Set<List<Object>> costMixed = new HashSet<>();
    // Set once the request is captured: what later calls are stamped with.
    Stamp stamp;
    String conversation = "";
    String agent = "";
    // Calls the client or HTTP layer captured in this request, for the OTel bridge's dedupe.
    final List<Seen> seen = new ArrayList<>();
    // When the request was captured or ended (0: still open).
    volatile long endedNanos;

    boolean expired(long now) {
      long ended = endedNanos;
      return ended != 0 && now - ended > carryWindowNanos;
    }
  }

  record Held(LlmCallRecord record, Origin origin) {}

  /** What a captured request stamps on its calls. {@code client} is null for "none" (never captured). */
  record Stamp(ApiLensClient client, String attribution, String method, String path, String appId,
      String environment, String consumerId, String consumerName, String consumerGroup) {}

  /** A server filter started capturing the request of {@code trace}: its LLM calls are held from now on. */
  public static void beginRequest(TraceContext trace) {
    if (trace != null && !trace.traceId().isEmpty() && trace.llmState() == null) {
      trace.llmState(new State());
    }
  }

  /**
   * The request was captured: sends its held calls with its endpoint and consumer, and stamps the
   * calls still to come. Server filters call it with the request's route template, whether or
   * not the request was sampled (calls are never sampled).
   */
  public static void stampRequest(ApiLensClient client, TraceContext trace, String method, String path,
      String appId, String environment, ApiLensConsumer consumer) {
    try {
      if (client == null || trace == null || !(trace.llmState() instanceof State state)) {
        return;
      }
      ApiLensConsumer who = consumer == null ? ApiLensConsumer.empty() : consumer;
      Stamp stamp = new Stamp(client, "request", Strings.clean(method).toUpperCase(Locale.ROOT), Strings.clean(path),
          Strings.firstNonBlank(appId, client.config().appId()),
          Strings.firstNonBlank(environment, client.config().environment()),
          who.id(), who.name(), who.group());
      List<Held> out;
      synchronized (state) {
        if (state.stamp != null) {
          return;
        }
        state.stamp = stamp;
        state.endedNanos = Math.max(System.nanoTime(), 1);
        out = new ArrayList<>(state.held);
        out.addAll(state.overflow.values());
        state.held.clear();
        state.overflow.clear();
      }
      for (Held held : out) {
        applyStamp(held.record(), stamp);
        send(client, held.record(), "", "");
      }
    } catch (RuntimeException ex) {
      // telemetry must never break the request
    }
  }

  /**
   * End-of-request hook (server filters, in a finally): calls of a request that was never
   * captured go out unattributed rather than being lost, and later ones as if made outside one.
   */
  public static void endRequest(TraceContext trace) {
    try {
      if (trace == null || !(trace.llmState() instanceof State state)) {
        return;
      }
      List<Held> out;
      synchronized (state) {
        if (state.stamp != null) {
          return;
        }
        state.stamp = new Stamp(null, "none", "", "", "", "", "", "", "");
        state.endedNanos = Math.max(System.nanoTime(), 1);
        out = new ArrayList<>(state.held);
        out.addAll(state.overflow.values());
        state.held.clear();
        state.overflow.clear();
      }
      Recorder rec = recorder;
      if (rec == null) {
        return;
      }
      for (Held held : out) {
        attributeOutside(held.record(), held.origin());
        send(rec.client(), held.record(), rec.appId(), rec.environment());
      }
    } catch (RuntimeException ex) {
      // telemetry must never break the request
    }
  }

  // ---- cross-layer dedupe (spec A16) ------------------------------------------

  /** A call the client or HTTP layer captured, remembered so the OTel bridge skips its framework span. */
  record Seen(String responseId, String requestModel, String responseModel, long startMillis) {}

  /** Start times closer than this, with the same model and no response id to tell them apart, are one call. */
  static final long SAME_CALL_MILLIS = 50;
  /** How long a captured call is remembered after its request: a streamed span can end after the response. */
  static final long SEEN_TTL_NANOS = java.util.concurrent.TimeUnit.MINUTES.toNanos(2);
  /** Bounds of the memory outside requests: traces, calls per trace, response ids. */
  static final int SEEN_MAX_TRACES = 10_000;
  static final int SEEN_MAX_PER_TRACE = 1_000;
  static final int SEEN_MAX_IDS = 50_000;

  /** One trace's captured calls; guarded by its own monitor. */
  static final class TraceSeen {
    final List<Seen> calls = new ArrayList<>();
    volatile long touchedNanos = System.nanoTime();
  }

  // trace id -> calls the client or HTTP layer captured in it; outlives the request's stamping.
  private static final java.util.concurrent.ConcurrentHashMap<String, TraceSeen> SEEN_BY_TRACE =
      new java.util.concurrent.ConcurrentHashMap<>();
  // provider response id -> when it was captured: ids are unique, so they dedupe across traces.
  private static final java.util.concurrent.ConcurrentHashMap<String, Long> SEEN_IDS =
      new java.util.concurrent.ConcurrentHashMap<>();

  private static void remember(LlmCallRecord record, TraceContext requestTrace) {
    Seen seen = new Seen(record.responseId, record.requestModel, record.responseModel,
        record.timestamp.toEpochMilli());
    long now = System.nanoTime();
    if (!seen.responseId().isEmpty()) {
      if (SEEN_IDS.size() >= SEEN_MAX_IDS) {
        SEEN_IDS.values().removeIf(at -> now - at > SEEN_TTL_NANOS);
        if (SEEN_IDS.size() >= SEEN_MAX_IDS) {
          SEEN_IDS.clear();
        }
      }
      SEEN_IDS.put(seen.responseId(), now);
    }
    // Held by the request while it lives (never evicted under a long span), and per trace for a
    // span ending after the request was stamped.
    if (requestTrace != null && requestTrace.llmState() instanceof State state) {
      synchronized (state) {
        if (state.seen.size() < SEEN_MAX_PER_TRACE) {
          state.seen.add(seen);
        }
      }
    }
    for (String traceId : new String[] {record.traceId, requestTrace == null ? "" : requestTrace.traceId()}) {
      if (traceId == null || traceId.isEmpty()) {
        continue;
      }
      if (SEEN_BY_TRACE.size() >= SEEN_MAX_TRACES && !SEEN_BY_TRACE.containsKey(traceId)) {
        SEEN_BY_TRACE.values().removeIf(t -> now - t.touchedNanos > SEEN_TTL_NANOS);
        if (SEEN_BY_TRACE.size() >= SEEN_MAX_TRACES) {
          continue; // full of live traces: the ingest dedupe is the backstop
        }
      }
      TraceSeen t = SEEN_BY_TRACE.computeIfAbsent(traceId, k -> new TraceSeen());
      synchronized (t) {
        if (t.calls.size() < SEEN_MAX_PER_TRACE) {
          t.calls.add(seen);
        }
        t.touchedNanos = now;
      }
      if (traceId.equals(record.traceId)) {
        break; // the same trace twice
      }
    }
  }

  /**
   * True when the client or HTTP layer already captured the call a framework span describes: the
   * same response id, or (when either has none) the same model started within {@link
   * #SAME_CALL_MILLIS} in the same request or trace. Framework calls are never remembered, so two
   * framework calls never dedupe each other.
   */
  static boolean capturedElsewhere(LlmCallRecord record) {
    long now = System.nanoTime();
    if (!record.responseId.isEmpty()) {
      Long at = SEEN_IDS.get(record.responseId);
      if (at != null && now - at <= SEEN_TTL_NANOS) {
        return true;
      }
    }
    TraceContext requestTrace = requestTrace(null);
    if (requestTrace != null && requestTrace.llmState() instanceof State state) {
      synchronized (state) {
        if (matches(state.seen, record)) {
          return true;
        }
      }
    }
    TraceSeen t = record.traceId.isEmpty() ? null : SEEN_BY_TRACE.get(record.traceId);
    if (t != null && now - t.touchedNanos <= SEEN_TTL_NANOS) {
      synchronized (t) {
        return matches(t.calls, record);
      }
    }
    return false;
  }

  private static boolean matches(List<Seen> seen, LlmCallRecord record) {
    long start = record.timestamp.toEpochMilli();
    for (Seen s : seen) {
      if (!record.responseId.isEmpty() && !s.responseId().isEmpty()) {
        if (record.responseId.equals(s.responseId())) {
          return true;
        }
        continue;
      }
      if (Math.abs(s.startMillis() - start) <= SAME_CALL_MILLIS
          && sameModel(record.requestModel, record.responseModel, s.requestModel(), s.responseModel())) {
        return true;
      }
    }
    return false;
  }

  /** Forgets the remembered calls (tests). */
  static void clearRecent() {
    SEEN_BY_TRACE.clear();
    SEEN_IDS.clear();
  }

  private static boolean sameModel(String req, String resp, String otherReq, String otherResp) {
    for (String a : new String[] {req, resp}) {
      if (!a.isEmpty() && (a.equals(otherReq) || a.equals(otherResp))) {
        return true;
      }
    }
    return false;
  }

  /** Routes one finished call: holds it for its request, or sends it. */
  static void dispatch(LlmCallRecord record, Origin origin) {
    Recorder rec = recorder;
    if (rec == null) {
      return;
    }
    Origin o = origin == null ? captureOrigin(null) : origin;
    if (!"otel".equals(record.captureLayer)) {
      remember(record, o.trace());
    }
    if (record.conversationId.isEmpty()) {
      record.conversationId = o.conversation();
    }
    if (record.agentName.isEmpty()) {
      record.agentName = o.agent();
    }
    TraceContext trace = o.trace();
    if (trace != null && trace.llmState() instanceof State state) {
      if (record.traceId.isEmpty()) {
        record.traceId = trace.traceId();
      }
      Stamp stamp;
      synchronized (state) {
        stamp = state.stamp;
        if (stamp == null) {
          state.count++;
          if (state.count > MAX_LLM_CALLS_PER_REQUEST) {
            addOverflow(state, record, o);
          } else {
            state.held.add(new Held(record, o));
          }
          return;
        }
      }
      if ("request".equals(stamp.attribution())) {
        applyStamp(record, stamp);
        // Finished after the request was captured (a stream read later, a worker): part of the
        // request's cost, not of its latency.
        record.afterResponse = true;
        send(stamp.client(), record, "", "");
        return;
      }
    } else if (trace != null && record.traceId.isEmpty()) {
      record.traceId = trace.traceId();
    }
    // Outside a request, or its request was never captured (an excluded path).
    attributeOutside(record, o);
    send(rec.client(), record, rec.appId(), rec.environment());
  }

  private static void attributeOutside(LlmCallRecord record, Origin origin) {
    Map<String, String> carried = origin.propagated();
    if (carried != null && !carried.isEmpty()) {
      record.attribution = "propagated";
      if (record.traceId.isEmpty()) {
        record.traceId = carried.getOrDefault("trace_id", "");
      }
      record.consumerId = carried.getOrDefault("consumer_id", "");
      if (record.conversationId.isEmpty()) {
        record.conversationId = carried.getOrDefault("conversation_id", "");
      }
      record.jobName = origin.job();
    } else if (!origin.job().isEmpty()) {
      record.attribution = "job";
      record.jobName = origin.job();
    } else {
      record.attribution = "none";
    }
  }

  private static void addOverflow(State state, LlmCallRecord record, Origin origin) {
    // Keyed by everything a row's price depends on, unit kind included, so a summed row never
    // carries units of two kinds (or units without a kind).
    List<Object> key = List.of(record.provider,
        record.responseModel.isEmpty() ? record.requestModel : record.responseModel,
        record.operation, record.serviceTier, record.unitKind);
    Held entry = state.overflow.get(key);
    if (entry == null) {
      record.responseId = "";
      record.finishReason = "overflow";
      record.toolCalls = new ArrayList<>();
      record.ttftMs = null;
      state.overflow.put(key, new Held(record, origin));
      return;
    }
    LlmCallRecord agg = entry.record();
    agg.input += record.input;
    agg.cacheRead += record.cacheRead;
    agg.cacheWrite5m += record.cacheWrite5m;
    agg.cacheWrite1h += record.cacheWrite1h;
    agg.output += record.output;
    agg.reasoning += record.reasoning;
    agg.audioIn += record.audioIn;
    agg.audioOut += record.audioOut;
    agg.imageIn += record.imageIn;
    agg.units += record.units;
    // A gateway cost holds only while every folded call reported one: a row mixing priced and
    // unreported calls would otherwise claim the partial sum as the whole cost. Unknown, it is
    // priced from the tokens instead.
    if (state.costMixed.contains(key) || (agg.providerCostUsd == null) != (record.providerCostUsd == null)) {
      state.costMixed.add(key);
      agg.providerCostUsd = null;
    } else if (record.providerCostUsd != null) {
      agg.providerCostUsd = agg.providerCostUsd + record.providerCostUsd;
    }
    agg.durationMs += record.durationMs;
    agg.usageEstimated = agg.usageEstimated || record.usageEstimated;
    if ("error".equals(record.status)) {
      agg.status = "error";
    }
  }

  private static void applyStamp(LlmCallRecord record, Stamp stamp) {
    record.attribution = stamp.attribution();
    record.method = stamp.method();
    record.path = stamp.path();
    record.consumerId = stamp.consumerId();
    record.consumerName = stamp.consumerName();
    record.consumerGroup = stamp.consumerGroup();
    if (record.appId.isEmpty()) {
      record.appId = stamp.appId();
    }
    if (record.environment.isEmpty()) {
      record.environment = stamp.environment();
    }
  }

  private static void send(ApiLensClient client, LlmCallRecord record, String appId, String environment) {
    if (client == null) {
      return;
    }
    if (record.appId.isEmpty()) {
      record.appId = Strings.firstNonBlank(appId, client.config().appId());
    }
    if (record.environment.isEmpty()) {
      record.environment = Strings.firstNonBlank(environment, client.config().environment());
    }
    try {
      client.captureLlmCall(record);
    } catch (RuntimeException ex) {
      // telemetry must never break the app
    }
  }
}
