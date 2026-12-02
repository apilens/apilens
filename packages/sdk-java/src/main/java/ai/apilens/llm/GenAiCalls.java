package ai.apilens.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Framework GenAI spans as LLM calls (ADR 0011, plan P7): the OTel GenAI conventions ({@code
 * gen_ai.*}), OpenInference ({@code llm.*}), OpenLLMetry legacy keys, the Vercel AI SDK ({@code
 * ai.*}) and Spring AI, mapped as ingest's OTLP normaliser ({@code internal/ingest/genai.go}) maps
 * them. Only generation spans are calls; agent, chain, workflow and tool spans are structure,
 * even when they carry rolled-up usage (spec A17).
 *
 * <p>The OTel-free half of {@link ai.apilens.llm.otel.ApiLensGenAiSpanProcessor}: it reads a
 * span's attributes as a plain map, so this package needs no OpenTelemetry on the classpath.
 * Not an application API.
 */
public final class GenAiCalls {
  private GenAiCalls() {}

  /** What a span is to the AI view. */
  public enum Role { GENERATION, AGENT, TOOL, STRUCTURE, NONE }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Set<String> GENERATION_OPS =
      Set.of("chat", "text_completion", "generate_content", "embeddings", "responses");
  private static final Set<String> VERCEL_CHAT_OPS = Set.of("ai.generateText.doGenerate", "ai.streamText.doStream",
      "ai.generateObject.doGenerate", "ai.streamObject.doStream");
  private static final Set<String> VERCEL_EMBED_OPS = Set.of("ai.embed.doEmbed", "ai.embedMany.doEmbed");
  private static final Set<String> VERCEL_OUTER_OPS = Set.of("ai.generateText", "ai.streamText", "ai.generateObject",
      "ai.streamObject", "ai.embed", "ai.embedMany");
  private static final Set<String> OPENINFERENCE_STRUCTURE =
      Set.of("CHAIN", "RETRIEVER", "RERANKER", "GUARDRAIL", "EVALUATOR");
  private static final Pattern OPENINFERENCE_TOOL_CALL =
      Pattern.compile("^llm\\.output_messages\\.(\\d+)\\.message\\.tool_calls\\.(\\d+)\\.tool_call\\.function\\.name$");
  private static final int MAX_LABEL = 128;
  private static final String[] OUTPUT_KEYS = {"gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens",
      "llm.usage.completion_tokens", "llm.token_count.completion", "ai.usage.outputTokens",
      "ai.usage.completionTokens"};
  private static final Set<String> LEGACY_OUTPUT_KEYS =
      Set.of("gen_ai.usage.completion_tokens", "llm.usage.completion_tokens");

  /** The role of a span with {@code attrs} (values as OTel gives them: strings, numbers, lists) and {@code name}. */
  public static Role role(Map<String, ?> attrs, String name) {
    String op = str(attrs, "gen_ai.operation.name").toLowerCase(Locale.ROOT);
    String oi = str(attrs, "openinference.span.kind").toUpperCase(Locale.ROOT);
    String traceloop = str(attrs, "traceloop.span.kind").toLowerCase(Locale.ROOT);
    String vercel = str(attrs, "ai.operationId");
    String spring = str(attrs, "spring.ai.kind").toLowerCase(Locale.ROOT);
    if (op.equals("invoke_agent") || op.equals("create_agent") || oi.equals("AGENT") || traceloop.equals("agent")) {
      return Role.AGENT;
    }
    if (op.equals("execute_tool") || oi.equals("TOOL") || traceloop.equals("tool") || vercel.equals("ai.toolCall")
        || spring.equals("tool_call")) {
      return Role.TOOL;
    }
    if (OPENINFERENCE_STRUCTURE.contains(oi) || traceloop.equals("workflow") || traceloop.equals("task")
        || VERCEL_OUTER_OPS.contains(vercel) || op.equals("framework") || spring.equals("chat_client")
        || spring.equals("advisor")) {
      return Role.STRUCTURE;
    }
    if (GENERATION_OPS.contains(op) || oi.equals("LLM") || oi.equals("EMBEDDING") || VERCEL_CHAT_OPS.contains(vercel)
        || VERCEL_EMBED_OPS.contains(vercel)) {
      return Role.GENERATION;
    }
    String requestType = str(attrs, "llm.request.type").toLowerCase(Locale.ROOT);
    if (op.isEmpty() && (requestType.equals("chat") || requestType.equals("completion") || requestType.equals("embedding"))) {
      return Role.GENERATION;
    }
    if (op.isEmpty() && !first(attrs, "gen_ai.system", "gen_ai.provider.name").isEmpty()
        && !requestModel(attrs).isEmpty() && hasUsage(attrs)) {
      return Role.GENERATION;
    }
    return Role.NONE;
  }

  /** The agent an agent span names. */
  public static String agentName(Map<String, ?> attrs, String name) {
    String agent = first(attrs, "gen_ai.agent.name", "agent.name", "traceloop.entity.name");
    if (agent.isEmpty()) {
      agent = strip(name == null ? "" : name.trim(), "invoke_agent ");
    }
    return label(agent);
  }

  /**
   * Records a generation span as an LLM call of the current request (or, outside one, the job or
   * nothing, as client-captured calls are). Returns false, recording nothing, for a span that is
   * not a generation, when capture is off, or when the client or HTTP layer already captured the
   * same call. {@code ancestorAgent} is the nearest agent span above it (may be empty).
   */
  public static boolean record(Map<String, ?> attrs, String name, String traceId, String spanId, Instant start,
      double durationMs, boolean error, String ancestorAgent) {
    if (LlmContext.recorder() == null || role(attrs, name) != Role.GENERATION) {
      return false;
    }
    LlmCallRecord record = toRecord(attrs, traceId, spanId, start, durationMs, error, ancestorAgent);
    if (LlmContext.capturedElsewhere(record)) {
      return false;
    }
    LlmContext.dispatch(record, null);
    return true;
  }

  /** The call a generation span describes, before attribution. */
  static LlmCallRecord toRecord(Map<String, ?> attrs, String traceId, String spanId, Instant start, double durationMs,
      boolean error, String ancestorAgent) {
    LlmCallRecord r = new LlmCallRecord();
    r.captureLayer = "otel";
    r.timestamp = start == null ? Instant.now() : start;
    r.traceId = traceId == null ? "" : traceId;
    r.spanId = spanId == null ? "" : spanId;
    r.durationMs = Math.max(durationMs, 0.0);
    r.provider = provider(attrs);
    r.operation = operation(attrs);
    r.requestModel = requestModel(attrs);
    r.responseModel = label(first(attrs, "gen_ai.response.model", "ai.response.model", "llm.response.model",
        "llm.model_name"));
    if (r.requestModel.isEmpty() && r.responseModel.isEmpty()) {
      r.requestModel = "unknown";
    }
    r.responseId = label(first(attrs, "gen_ai.response.id", "ai.response.id"));
    r.finishReason = label(finishReason(attrs)).toLowerCase(Locale.ROOT);
    r.conversationId = clip256(first(attrs, "gen_ai.conversation.id", "session.id"));
    String agent = str(attrs, "gen_ai.agent.name");
    r.agentName = label(agent.isEmpty() ? (ancestorAgent == null ? "" : ancestorAgent) : agent);
    String vercel = str(attrs, "ai.operationId");
    r.streaming = vercel.endsWith("doStream") || bool(attrs, "llm.is_streaming") || bool(attrs, "gen_ai.request.stream");
    Double ttft = number(attrs, "ai.response.msToFirstChunk");
    if (ttft != null && ttft >= 0 && r.streaming) {
      r.ttftMs = ttft;
    }
    if (error) {
      r.status = "error";
      String type = str(attrs, "error.type");
      r.errorType = label(type.isEmpty() ? "error" : type);
    }
    long in = tokens(attrs, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.usage.prompt_tokens",
        "llm.token_count.prompt", "ai.usage.inputTokens", "ai.usage.promptTokens");
    String outKey = firstKey(attrs, OUTPUT_KEYS);
    long out = tokens(attrs, OUTPUT_KEYS);
    if (in == 0 && VERCEL_EMBED_OPS.contains(vercel)) {
      in = tokens(attrs, "ai.usage.tokens"); // Vercel embed spans report one count
    }
    long cacheRead = tokens(attrs, "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens",
        "llm.token_count.prompt_details.cache_read", "ai.usage.cachedInputTokens");
    long cacheWrite = tokens(attrs, "gen_ai.usage.cache_creation.input_tokens",
        "gen_ai.usage.cache_creation_input_tokens", "llm.token_count.prompt_details.cache_write");
    long reasoning = tokens(attrs, "gen_ai.usage.reasoning.output_tokens", "gen_ai.usage.reasoning_tokens",
        "llm.usage.reasoning_tokens", "llm.token_count.completion_details.reasoning", "ai.usage.reasoningTokens");
    long audioIn = tokens(attrs, "llm.token_count.prompt_details.audio");
    long audioOut = tokens(attrs, "llm.token_count.completion_details.audio");
    r.cacheRead = cacheRead;
    r.cacheWrite5m = cacheWrite;
    r.reasoning = reasoning;
    r.audioIn = audioIn;
    r.audioOut = audioOut;
    // Which totals include their details depends on who reported them (spec D5):
    // - OTel gen_ai semconv: input and output include cache and reasoning, for every provider.
    // - Vercel AI SDK spans (whichever key: its gen_ai.usage.* mirror ai.usage.*): the AI SDK v5
    //   anthropic provider's inputTokens is usage.input_tokens, which excludes cache reads and
    //   writes; the google provider's outputTokens is candidatesTokenCount, which excludes thoughts
    //   (its inputTokens, promptTokenCount, includes cached content).
    // - Legacy completion keys from Gemini are candidatesTokenCount too.
    boolean isVercel = !vercel.isEmpty();
    boolean gemini = r.provider.equals("gemini") || r.provider.equals("vertex_ai");
    boolean cacheInInput = !(isVercel && r.provider.equals("anthropic"));
    boolean reasoningInOutput = isVercel ? !gemini : !(gemini && LEGACY_OUTPUT_KEYS.contains(outKey));
    r.input = Math.max(0, in - (cacheInInput ? cacheRead + cacheWrite : 0) - audioIn);
    r.output = Math.max(0, out - (reasoningInOutput ? reasoning : 0) - audioOut);
    r.toolCalls = toolCalls(attrs);
    return r;
  }

  private static String requestModel(Map<String, ?> attrs) {
    return label(first(attrs, "gen_ai.request.model", "llm.request.model", "ai.model.id", "llm.model_name"));
  }

  private static String operation(Map<String, ?> attrs) {
    String op = str(attrs, "gen_ai.operation.name").toLowerCase(Locale.ROOT);
    if (GENERATION_OPS.contains(op)) {
      return op;
    }
    if (str(attrs, "openinference.span.kind").equalsIgnoreCase("EMBEDDING")
        || VERCEL_EMBED_OPS.contains(str(attrs, "ai.operationId"))) {
      return "embeddings";
    }
    switch (str(attrs, "llm.request.type").toLowerCase(Locale.ROOT)) {
      case "completion":
        return "text_completion";
      case "embedding":
        return "embeddings";
      default:
        return "chat";
    }
  }

  static String provider(Map<String, ?> attrs) {
    String p = first(attrs, "gen_ai.provider.name", "gen_ai.system", "llm.provider", "llm.system");
    if (p.isEmpty()) {
      p = str(attrs, "ai.model.provider");
      int dot = p.indexOf('.');
      String full = p.toLowerCase(Locale.ROOT);
      if (full.equals("google.generative-ai") || full.equals("google.vertex")) {
        p = full;
      } else if (dot > 0) {
        p = p.substring(0, dot);
      }
    }
    p = p.trim().toLowerCase(Locale.ROOT);
    switch (p) {
      case "aws.bedrock":
      case "amazon-bedrock":
        return "bedrock";
      case "azure.ai.openai":
      case "az.ai.openai":
      case "azure.ai.inference":
      case "azure-openai":
        return "azure";
      case "gcp.gemini":
      case "gcp.gen_ai":
      case "google":
      case "google.generative-ai":
        return "gemini";
      case "gcp.vertex_ai":
      case "google.vertex":
        return "vertex_ai";
      case "mistral_ai":
        return "mistral";
      case "x_ai":
        return "xai";
      case "":
        return "unknown";
      default:
        return label(p);
    }
  }

  private static String finishReason(Map<String, ?> attrs) {
    Object raw = attrs.get("gen_ai.response.finish_reasons");
    if (raw instanceof Collection<?> list) {
      for (Object item : list) {
        if (item != null && !item.toString().isBlank()) {
          return item.toString().trim();
        }
      }
    } else if (raw != null) {
      String text = raw.toString().trim();
      if (text.startsWith("[")) {
        try {
          JsonNode node = JSON.readTree(text);
          if (node.isArray() && node.size() > 0) {
            return node.get(0).asText("");
          }
        } catch (Exception ex) {
          // not JSON: the plain value
        }
      }
      if (!text.isEmpty()) {
        return text;
      }
    }
    return str(attrs, "ai.response.finishReason");
  }

  private static List<String> toolCalls(Map<String, ?> attrs) {
    List<String> out = new ArrayList<>();
    TreeMap<Long, String> ordered = new TreeMap<>();
    for (Map.Entry<String, ?> e : attrs.entrySet()) {
      Matcher m = OPENINFERENCE_TOOL_CALL.matcher(e.getKey());
      if (m.matches() && e.getValue() != null) {
        try {
          ordered.put(Long.parseLong(m.group(1)) * 10_000 + Long.parseLong(m.group(2)), e.getValue().toString());
        } catch (NumberFormatException ex) {
          // an index too large to be real
        }
      }
    }
    for (String name : ordered.values()) {
      addTool(out, name);
    }
    String vercel = str(attrs, "ai.response.toolCalls");
    if (vercel.startsWith("[")) {
      try {
        for (JsonNode call : JSON.readTree(vercel)) {
          addTool(out, call.path("toolName").asText(""));
        }
      } catch (Exception ex) {
        // not JSON: no tool names
      }
    }
    return out;
  }

  private static void addTool(List<String> out, String name) {
    String clean = label(name);
    if (!clean.isEmpty() && !out.contains(clean) && out.size() < LlmProviders.MAX_TOOL_CALLS) {
      out.add(clean);
    }
  }

  private static boolean hasUsage(Map<String, ?> attrs) {
    for (String key : attrs.keySet()) {
      if (key.startsWith("gen_ai.usage.") || key.startsWith("llm.usage.") || key.startsWith("llm.token_count.")) {
        return true;
      }
    }
    return false;
  }

  private static long tokens(Map<String, ?> attrs, String... keys) {
    for (String key : keys) {
      Double n = number(attrs, key);
      if (n != null) {
        return n < 0 || n.isNaN() ? 0 : (long) Math.min(n, (double) (1L << 32));
      }
    }
    return 0;
  }

  private static String firstKey(Map<String, ?> attrs, String... keys) {
    for (String key : keys) {
      if (number(attrs, key) != null) {
        return key;
      }
    }
    return "";
  }

  private static Double number(Map<String, ?> attrs, String key) {
    Object v = attrs.get(key);
    if (v instanceof Number n) {
      return n.doubleValue();
    }
    if (v instanceof String s && !s.isBlank()) {
      try {
        return Double.parseDouble(s.trim());
      } catch (NumberFormatException ex) {
        return null;
      }
    }
    return null;
  }

  private static boolean bool(Map<String, ?> attrs, String key) {
    Object v = attrs.get(key);
    return v instanceof Boolean b ? b : v != null && v.toString().trim().equalsIgnoreCase("true");
  }

  private static String first(Map<String, ?> attrs, String... keys) {
    for (String key : keys) {
      String v = str(attrs, key);
      if (!v.isEmpty()) {
        return v;
      }
    }
    return "";
  }

  private static String str(Map<String, ?> attrs, String key) {
    Object v = attrs == null ? null : attrs.get(key);
    if (v == null) {
      return "";
    }
    if (v instanceof Collection<?> list) {
      return list.isEmpty() ? "" : String.valueOf(list.iterator().next()).trim();
    }
    return v.toString().trim();
  }

  private static String strip(String value, String prefix) {
    return value.startsWith(prefix) ? value.substring(prefix.length()).trim() : value;
  }

  private static String label(String value) {
    String v = value == null ? "" : value.trim();
    return v.length() > MAX_LABEL ? v.substring(0, MAX_LABEL) : v;
  }

  private static String clip256(String value) {
    String v = value == null ? "" : value.trim();
    return v.length() > 256 ? v.substring(0, 256) : v;
  }
}
