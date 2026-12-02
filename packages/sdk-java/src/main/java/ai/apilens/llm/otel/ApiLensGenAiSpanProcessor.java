package ai.apilens.llm.otel;

import ai.apilens.llm.GenAiCalls;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Context;
import io.opentelemetry.sdk.common.CompletableResultCode;
import io.opentelemetry.sdk.trace.ReadWriteSpan;
import io.opentelemetry.sdk.trace.ReadableSpan;
import io.opentelemetry.sdk.trace.SpanProcessor;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.time.Instant;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * The in-process OTel bridge for framework GenAI spans (ADR 0011, plan P7.5).
 *
 * <p>Spring AI, LangChain4j and other frameworks record their model calls as OpenTelemetry spans
 * ({@code gen_ai.*}, OpenInference or OpenLLMetry attributes). This processor turns each
 * generation span into an LLM call of the request that made it, in-process, so it is stamped with
 * the request's endpoint and consumer like the calls the SDK captures on the HTTP clients, with no
 * extra ingest hop and no reconcile. Agent, chain and tool spans are structure, not calls; a
 * generation under an agent span gets that agent's name. A call the SDK already captured on the
 * HTTP client (same response id, or the same model started within 50 ms) is not recorded twice.
 *
 * <p>Needs {@code io.opentelemetry:opentelemetry-sdk-trace} (an optional dependency of this SDK)
 * and LLM capture turned on ({@code ApiLensLlm.instrument}, or the Spring Boot auto-config). With
 * Spring Boot's OpenTelemetry tracing the auto-config registers it as a {@code SpanProcessor}
 * bean; otherwise add it to the tracer provider:
 *
 * <pre>{@code
 * SdkTracerProvider provider = SdkTracerProvider.builder()
 *     .addSpanProcessor(new ApiLensGenAiSpanProcessor())
 *     .addSpanProcessor(BatchSpanProcessor.builder(exporter).build())
 *     .build();
 * }</pre>
 *
 * <p>It never throws: a span it cannot read is left alone.
 */
public final class ApiLensGenAiSpanProcessor implements SpanProcessor {
  private static final Logger LOGGER = Logger.getLogger(ApiLensGenAiSpanProcessor.class.getName());
  /** Open spans remembered for the agent lookup; past this the oldest are forgotten. */
  static final int MAX_OPEN_SPANS = 10_000;
  /** How many parents the agent lookup climbs. */
  private static final int MAX_DEPTH = 64;

  private record Open(String parentId, String agent) {}

  // spanId -> parent and agent name (agent spans only) of spans still open.
  private final Map<String, Open> open = new LinkedHashMap<>(256, 0.75f, false) {
    @Override
    protected boolean removeEldestEntry(Map.Entry<String, Open> eldest) {
      return size() > MAX_OPEN_SPANS;
    }
  };

  @Override
  public void onStart(Context parentContext, ReadWriteSpan span) {
    try {
      Map<String, Object> attrs = attributes(span.toSpanData());
      String agent = GenAiCalls.role(attrs, span.getName()) == GenAiCalls.Role.AGENT
          ? GenAiCalls.agentName(attrs, span.getName()) : "";
      SpanContext parent = span.getParentSpanContext();
      String parentId = parent != null && parent.isValid() ? parent.getSpanId() : "";
      synchronized (open) {
        open.put(span.getSpanContext().getSpanId(), new Open(parentId, agent));
      }
    } catch (RuntimeException ex) {
      LOGGER.log(Level.FINE, "apilens: GenAI span start skipped", ex);
    }
  }

  @Override
  public boolean isStartRequired() {
    return true;
  }

  @Override
  public void onEnd(ReadableSpan span) {
    try {
      SpanData data = span.toSpanData();
      String spanId = data.getSpanId();
      String ancestor;
      synchronized (open) {
        ancestor = ancestorAgent(data.getParentSpanId());
        open.remove(spanId);
      }
      Map<String, Object> attrs = attributes(data);
      long start = data.getStartEpochNanos();
      long end = data.getEndEpochNanos();
      GenAiCalls.record(attrs, data.getName(), data.getTraceId(), spanId,
          Instant.ofEpochSecond(0, start), end > start ? (end - start) / 1e6 : 0,
          data.getStatus().getStatusCode() == StatusCode.ERROR, ancestor);
    } catch (RuntimeException ex) {
      LOGGER.log(Level.FINE, "apilens: GenAI span skipped", ex);
    }
  }

  @Override
  public boolean isEndRequired() {
    return true;
  }

  @Override
  public CompletableResultCode shutdown() {
    synchronized (open) {
      open.clear();
    }
    return CompletableResultCode.ofSuccess();
  }

  /** The nearest open agent span at or above {@code spanId}; caller holds {@code open}. */
  private String ancestorAgent(String spanId) {
    String id = spanId;
    for (int depth = 0; depth < MAX_DEPTH && id != null && !id.isEmpty(); depth++) {
      Open o = open.get(id);
      if (o == null) {
        return "";
      }
      if (!o.agent().isEmpty()) {
        return o.agent();
      }
      id = o.parentId();
    }
    return "";
  }

  private static Map<String, Object> attributes(SpanData data) {
    Map<String, Object> out = new HashMap<>();
    data.getAttributes().forEach((AttributeKey<?> key, Object value) -> {
      if (key != null && value != null) {
        out.put(key.getKey(), value);
      }
    });
    return out;
  }
}
