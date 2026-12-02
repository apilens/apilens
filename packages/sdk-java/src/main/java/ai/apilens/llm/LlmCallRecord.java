package ai.apilens.llm;

import ai.apilens.ApiLensConfig;
import ai.apilens.ApiLensVersion;
import ai.apilens.internal.Strings;
import ai.apilens.internal.Wire;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * One call the app made to an LLM provider ({@code POST /v1/llm-calls}).
 *
 * <p>Token buckets never overlap: {@code input} excludes cache reads and writes, {@code output}
 * excludes reasoning (ADR 0011). Never sampled: the SDK sends every call so tokens and cost per
 * endpoint stay exact. Mutable because the request's endpoint and consumer are stamped on it when
 * the request ends; only the capture code changes it.
 */
public final class LlmCallRecord {
  /** Fixed per-record overhead added to the variable-length fields when estimating size. */
  private static final int OVERHEAD_BYTES = 768;

  Instant timestamp = Instant.now();
  String environment = "";
  String provider = "";
  String requestModel = "";
  String responseModel = "";
  String operation = "chat";
  String projectSlug = "";
  String appId = "";
  String traceId = "";
  String spanId = "";
  String responseId = "";
  String attribution = "";
  String method = "";
  String path = "";
  String consumerId = "";
  String consumerName = "";
  String consumerGroup = "";
  String jobName = "";
  String serviceTier = "";
  long input;
  long cacheRead;
  long cacheWrite5m;
  long cacheWrite1h;
  long output;
  long reasoning;
  long audioIn;
  long audioOut;
  long imageIn;
  double units;
  String unitKind = "";
  Double providerCostUsd;
  String status = "ok";
  String errorType = "";
  String finishReason = "";
  int attempt = 1;
  boolean streaming;
  boolean usageEstimated;
  boolean afterResponse;
  double durationMs;
  Double ttftMs;
  String agentName = "";
  String conversationId = "";
  List<String> toolCalls = new ArrayList<>();
  String captureLayer = "http";
  // Opt-in prompt and reply (P8.2), already redacted and capped; null when not captured, or
  // dropped because the request was sampled out.
  Map<String, Object> content;
  int contentBytes;
  // Bytes of the kept text and arguments (the per-request held-content bound counts these).
  int contentTextBytes;

  LlmCallRecord() {}

  public String provider() {
    return provider;
  }

  public String attribution() {
    return attribution;
  }

  /** True when the record carries the call's prompt and reply. */
  public boolean hasContent() {
    return content != null;
  }

  /** Drops the prompt and reply (the request was sampled out); the call itself is still sent. */
  void dropContent() {
    content = null;
    contentBytes = 0;
    contentTextBytes = 0;
  }

  /** Queue-size estimate: variable-length fields plus a fixed per-record overhead. */
  public int estimatedBytes() {
    int total = OVERHEAD_BYTES + path.length() + consumerName.length() + consumerGroup.length()
        + requestModel.length() + responseModel.length() + responseId.length() + jobName.length()
        + conversationId.length() + agentName.length() + (content == null ? 0 : contentBytes);
    for (String tool : toolCalls) {
      total += tool.length() + 4;
    }
    return total;
  }

  /** The {@code llm_calls[]} item ingest expects; blank app, environment and release come from {@code config}. */
  public Map<String, Object> toWire(ApiLensConfig config) {
    Map<String, Object> wire = Wire.map();
    wire.put("project_slug", Strings.firstNonBlank(projectSlug, config.projectSlug()));
    wire.put("app_id", Strings.firstNonBlank(appId, config.appId()));
    wire.put("timestamp", Wire.isoUtc(timestamp));
    wire.put("environment", Strings.firstNonBlank(environment, config.environment()));
    wire.put("provider", provider);
    wire.put("request_model", requestModel);
    wire.put("response_model", responseModel);
    wire.put("operation", operation);
    Map<String, Object> usage = new LinkedHashMap<>();
    usage.put("input", input);
    usage.put("cache_read", cacheRead);
    usage.put("cache_write_5m", cacheWrite5m);
    usage.put("cache_write_1h", cacheWrite1h);
    usage.put("output", output);
    usage.put("reasoning", reasoning);
    usage.put("audio_in", audioIn);
    usage.put("audio_out", audioOut);
    usage.put("image_in", imageIn);
    wire.put("usage", usage);
    wire.put("status", status);
    wire.put("attempt", Math.max(attempt, 1));
    wire.put("streaming", streaming);
    wire.put("usage_estimated", usageEstimated);
    wire.put("after_response", afterResponse);
    wire.put("duration_ms", Math.max(durationMs, 0.0));
    wire.put("capture_layer", captureLayer);
    wire.put("sdk", "apilens-java-sdk/" + ApiLensVersion.VERSION);
    putIfSet(wire, "trace_id", traceId);
    putIfSet(wire, "span_id", spanId);
    putIfSet(wire, "response_id", responseId);
    putIfSet(wire, "attribution", attribution);
    putIfSet(wire, "method", method);
    putIfSet(wire, "path", path);
    putIfSet(wire, "consumer_id", consumerId);
    putIfSet(wire, "consumer_name", consumerName);
    putIfSet(wire, "consumer_group", consumerGroup);
    putIfSet(wire, "job_name", jobName);
    putIfSet(wire, "service_tier", serviceTier);
    putIfSet(wire, "error_type", errorType);
    putIfSet(wire, "finish_reason", finishReason);
    putIfSet(wire, "agent_name", agentName);
    putIfSet(wire, "conversation_id", conversationId);
    putIfSet(wire, "release", config.release());
    if (units > 0) {
      wire.put("units", units);
      wire.put("unit_kind", unitKind);
    }
    if (providerCostUsd != null) {
      wire.put("provider_cost_usd", providerCostUsd);
    }
    if (ttftMs != null) {
      wire.put("ttft_ms", Math.max(ttftMs, 0.0));
    }
    if (!toolCalls.isEmpty()) {
      wire.put("tool_calls", List.copyOf(toolCalls.subList(0, Math.min(toolCalls.size(), LlmProviders.MAX_TOOL_CALLS))));
    }
    if (content != null) {
      wire.put("content", content);
    }
    return wire;
  }

  private static void putIfSet(Map<String, Object> wire, String key, String value) {
    if (value != null && !value.isEmpty()) {
      wire.put(key, value);
    }
  }
}
