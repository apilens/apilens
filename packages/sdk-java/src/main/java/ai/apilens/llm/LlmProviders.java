package ai.apilens.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Which outbound calls are LLM calls, and how to read their usage.
 *
 * <p>Each provider API has a parser turning a response (a JSON body, or the events of a stream)
 * into a {@link Usage} with non-overlapping token buckets (ADR 0011): {@code input} excludes cache
 * reads and writes, {@code output} excludes reasoning. Providers disagree on totals: OpenAI's
 * {@code prompt_tokens} includes cached tokens, Anthropic's {@code input_tokens} does not, Gemini
 * counts thinking tokens apart from candidates. The golden table in {@code test/fixtures/llm} pins
 * these rules for every SDK; this is a port of the Python SDK's {@code llm/_providers.py}.
 */
public final class LlmProviders {
  /** Tool names kept per call (the ingest edge keeps as many). */
  public static final int MAX_TOOL_CALLS = 32;

  static final ObjectMapper JSON = new ObjectMapper();

  // Host -> provider. A host not listed is not an LLM call unless the app adds it with
  // llmHosts (a gateway, a self-hosted model server).
  private static final Map<String, String> HOSTS = Map.ofEntries(
      Map.entry("api.openai.com", "openai"),
      Map.entry("api.anthropic.com", "anthropic"),
      Map.entry("generativelanguage.googleapis.com", "gemini"),
      Map.entry("aiplatform.googleapis.com", "vertex_ai"),
      Map.entry("api.mistral.ai", "mistral"),
      Map.entry("openrouter.ai", "openrouter"),
      Map.entry("api.groq.com", "groq"),
      Map.entry("api.together.xyz", "together_ai"),
      Map.entry("api.together.ai", "together_ai"),
      Map.entry("api.deepseek.com", "deepseek"),
      Map.entry("api.x.ai", "xai"),
      Map.entry("api.fireworks.ai", "fireworks_ai"),
      Map.entry("api.cohere.com", "cohere"),
      Map.entry("api.cohere.ai", "cohere"),
      Map.entry("api.perplexity.ai", "perplexity"),
      Map.entry("api.cerebras.ai", "cerebras"),
      Map.entry("api.deepinfra.com", "deepinfra"));
  private static final String[][] HOST_SUFFIXES = {
      {".openai.azure.com", "azure"},
      {".services.ai.azure.com", "azure"},
      {"-aiplatform.googleapis.com", "vertex_ai"},
  };
  // bedrock-runtime.<region>.amazonaws.com (and the FIPS endpoints).
  private static final Pattern BEDROCK_HOST =
      Pattern.compile("^bedrock-runtime(?:-fips)?\\.[a-z0-9-]+\\.amazonaws\\.com(?:\\.cn)?$");

  // API shapes, by path.
  static final String OPENAI_CHAT = "openai_chat";
  static final String OPENAI_COMPLETIONS = "openai_completions";
  static final String OPENAI_RESPONSES = "openai_responses";
  static final String OPENAI_EMBEDDINGS = "openai_embeddings";
  static final String OPENAI_IMAGES = "openai_images";
  static final String ANTHROPIC_MESSAGES = "anthropic_messages";
  static final String GEMINI = "gemini";
  static final String GEMINI_EMBED = "gemini_embed";
  static final String OLLAMA = "ollama";
  static final String COHERE_CHAT = "cohere_chat";
  static final String BEDROCK_CONVERSE = "bedrock_converse";
  static final String BEDROCK_INVOKE = "bedrock_invoke";

  private static final Map<String, String> OPERATIONS = Map.ofEntries(
      Map.entry(OPENAI_CHAT, "chat"),
      Map.entry(OPENAI_COMPLETIONS, "text_completion"),
      Map.entry(OPENAI_RESPONSES, "responses"),
      Map.entry(OPENAI_EMBEDDINGS, "embeddings"),
      Map.entry(OPENAI_IMAGES, "image_generation"),
      Map.entry(ANTHROPIC_MESSAGES, "chat"),
      Map.entry(GEMINI, "generate_content"),
      Map.entry(GEMINI_EMBED, "embeddings"),
      Map.entry(OLLAMA, "chat"),
      Map.entry(COHERE_CHAT, "chat"),
      Map.entry(BEDROCK_CONVERSE, "chat"),
      Map.entry(BEDROCK_INVOKE, "chat"));

  static final int FULL_PARSE_BYTES = 1024 * 1024;
  private static final Pattern MODEL_RE = Pattern.compile("\"model\"\\s*:\\s*\"([^\"]{1,200})\"");
  private static final Pattern STREAM_RE = Pattern.compile("\"stream\"\\s*:\\s*true");
  // What an error type may look like (a code, not a message that could quote the request).
  private static final Pattern ERROR_CODE_RE = Pattern.compile("^[A-Za-z0-9_.:-]{1,64}$");
  private static final Pattern GEMINI_MODEL_RE = Pattern.compile("/models/([^/:]+):(\\w+)");
  private static final Pattern AZURE_DEPLOYMENT_RE = Pattern.compile("/deployments/([^/]+)/");
  private static final Pattern BEDROCK_PATH_RE =
      Pattern.compile("/model/([^/]+)/(converse-stream|converse|invoke-with-response-stream|invoke)$");

  private LlmProviders() {}

  /** An outbound call recognised as an LLM call. */
  public static final class Target {
    final String provider;
    final String api;
    final String operation;
    // Model named by the URL (Gemini, Vertex, an Azure deployment, Bedrock); the body may name it too.
    String urlModel = "";
    boolean streamingUrl;

    Target(String provider, String api, String operation) {
      this.provider = provider;
      this.api = api;
      this.operation = operation;
    }

    public String provider() {
      return provider;
    }

    public String operation() {
      return operation;
    }
  }

  /**
   * The LLM target of {@code host} (with {@code :port} when not the default) and {@code path}, or
   * {@code null} when it is not one. {@code extraHosts} maps lower-case hosts to provider names.
   */
  public static Target match(String host, String path, Map<String, String> extraHosts) {
    String full = host == null ? "" : host.toLowerCase(Locale.ROOT);
    int colon = full.indexOf(':');
    String bare = colon >= 0 ? full.substring(0, colon) : full;
    String provider = "";
    if (extraHosts != null && !extraHosts.isEmpty()) {
      provider = extraHosts.getOrDefault(full, extraHosts.getOrDefault(bare, ""));
    }
    if (provider.isEmpty()) {
      provider = HOSTS.getOrDefault(bare, "");
    }
    if (provider.isEmpty()) {
      for (String[] suffix : HOST_SUFFIXES) {
        if (bare.endsWith(suffix[0])) {
          provider = suffix[1];
          break;
        }
      }
    }
    if (provider.isEmpty() && bare.startsWith("bedrock-runtime") && BEDROCK_HOST.matcher(bare).matches()) {
      provider = "bedrock";
    }
    if (provider.isEmpty() && (bare.equals("localhost") || bare.equals("127.0.0.1")) && full.endsWith(":11434")) {
      provider = "ollama";
    }
    if (provider.isEmpty()) {
      return null;
    }
    String p = path == null ? "" : path;
    int query = p.indexOf('?');
    if (query >= 0) {
      p = p.substring(0, query);
    }
    while (p.endsWith("/")) {
      p = p.substring(0, p.length() - 1);
    }
    String api = "bedrock".equals(provider) ? bedrockApi(p) : apiForPath(p);
    if (api.isEmpty()) {
      return null;
    }
    Target target = new Target(provider, api, OPERATIONS.get(api));
    if (api.equals(GEMINI) || api.equals(GEMINI_EMBED) || api.equals(ANTHROPIC_MESSAGES)) {
      // Vertex names Claude in the URL too: .../models/claude-x:streamRawPredict
      Matcher m = GEMINI_MODEL_RE.matcher(p);
      if (m.find()) {
        target.urlModel = m.group(1);
        target.streamingUrl = m.group(2).startsWith("stream");
      }
    } else if (api.equals(BEDROCK_CONVERSE) || api.equals(BEDROCK_INVOKE)) {
      Matcher m = BEDROCK_PATH_RE.matcher(p);
      if (m.find()) {
        target.urlModel = urlDecode(m.group(1));
        target.streamingUrl = m.group(2).endsWith("stream");
      }
    }
    Matcher azure = AZURE_DEPLOYMENT_RE.matcher(p);
    if (azure.find()) {
      target.urlModel = azure.group(1);
    }
    return target;
  }

  private static String apiForPath(String p) {
    String lower = p.toLowerCase(Locale.ROOT);
    if (p.endsWith("/chat/completions")) {
      return OPENAI_CHAT;
    }
    if (p.endsWith("/completions")) {
      return OPENAI_COMPLETIONS;
    }
    if (p.endsWith("/responses")) {
      return OPENAI_RESPONSES;
    }
    if (p.endsWith("/embeddings")) {
      return OPENAI_EMBEDDINGS;
    }
    if (p.endsWith("/images/generations")) {
      return OPENAI_IMAGES;
    }
    if (p.endsWith("/messages") || lower.contains(":rawpredict") || lower.contains(":streamrawpredict")) {
      return ANTHROPIC_MESSAGES;
    }
    if (p.contains(":generateContent") || p.contains(":streamGenerateContent")) {
      return GEMINI;
    }
    if (p.contains(":embedContent") || p.contains(":batchEmbedContents")) {
      return GEMINI_EMBED;
    }
    if (p.endsWith("/api/chat") || p.endsWith("/api/generate")) {
      return OLLAMA;
    }
    if (p.endsWith("/v2/chat")) {
      return COHERE_CHAT;
    }
    return "";
  }

  private static String bedrockApi(String p) {
    Matcher m = BEDROCK_PATH_RE.matcher(p);
    if (!m.find()) {
      return "";
    }
    return m.group(2).startsWith("converse") ? BEDROCK_CONVERSE : BEDROCK_INVOKE;
  }

  private static String urlDecode(String value) {
    try {
      return java.net.URLDecoder.decode(value, StandardCharsets.UTF_8);
    } catch (IllegalArgumentException ex) {
      return value;
    }
  }

  /** What the request body says: model, stream flag, service tier. */
  static final class RequestInfo {
    String model = "";
    boolean stream;
    String serviceTier = "";
    boolean includeUsage;
    // The request body's size, standing in for the prompt's when a stream reports no usage.
    long promptChars;
  }

  // Values never read for usage and often most of a body: skipped by readLean, not built.
  private static final java.util.Set<String> LEAN_SKIP = java.util.Set.of("embedding", "b64_json", "logprobs");

  /**
   * A JSON tree of {@code bytes} built by a streaming parser that skips the values of {@link
   * #LEAN_SKIP} fields (left as null): an 8 MB embeddings response costs a token scan, not a tree
   * of a million numbers.
   */
  static JsonNode readLean(byte[] bytes, int offset, int length) throws IOException {
    try (com.fasterxml.jackson.core.JsonParser parser = JSON.getFactory().createParser(bytes, offset, length)) {
      com.fasterxml.jackson.core.JsonToken first = parser.nextToken();
      if (first == null) {
        return null;
      }
      JsonNode node = leanValue(parser, first);
      if (parser.nextToken() != null) {
        throw new IOException("trailing content");
      }
      return node;
    }
  }

  private static JsonNode leanValue(com.fasterxml.jackson.core.JsonParser parser,
      com.fasterxml.jackson.core.JsonToken token) throws IOException {
    var nodes = JSON.getNodeFactory();
    switch (token) {
      case START_OBJECT -> {
        var object = nodes.objectNode();
        com.fasterxml.jackson.core.JsonToken field;
        while ((field = parser.nextToken()) == com.fasterxml.jackson.core.JsonToken.FIELD_NAME) {
          String name = parser.currentName();
          com.fasterxml.jackson.core.JsonToken value = parser.nextToken();
          if (LEAN_SKIP.contains(name)) {
            parser.skipChildren();
            object.putNull(name);
          } else {
            object.set(name, leanValue(parser, value));
          }
        }
        if (field != com.fasterxml.jackson.core.JsonToken.END_OBJECT) {
          throw new IOException("truncated");
        }
        return object;
      }
      case START_ARRAY -> {
        var array = nodes.arrayNode();
        com.fasterxml.jackson.core.JsonToken next;
        while ((next = parser.nextToken()) != com.fasterxml.jackson.core.JsonToken.END_ARRAY) {
          if (next == null) {
            throw new IOException("truncated");
          }
          array.add(leanValue(parser, next));
        }
        return array;
      }
      case VALUE_STRING -> {
        return nodes.textNode(parser.getText());
      }
      case VALUE_NUMBER_INT -> {
        return parser.getNumberType() == com.fasterxml.jackson.core.JsonParser.NumberType.BIG_INTEGER
            ? nodes.numberNode(parser.getBigIntegerValue()) : nodes.numberNode(parser.getLongValue());
      }
      case VALUE_NUMBER_FLOAT -> {
        return nodes.numberNode(parser.getDoubleValue());
      }
      case VALUE_TRUE -> {
        return nodes.booleanNode(true);
      }
      case VALUE_FALSE -> {
        return nodes.booleanNode(false);
      }
      case VALUE_NULL -> {
        return nodes.nullNode();
      }
      default -> throw new IOException("unexpected token " + token);
    }
  }

  static RequestInfo parseRequest(Target target, byte[] body) {
    RequestInfo info = new RequestInfo();
    info.model = target.urlModel;
    info.stream = target.streamingUrl;
    if (body == null || body.length == 0) {
      return info;
    }
    info.promptChars = body.length;
    if (body.length > FULL_PARSE_BYTES) {
      // A large (multimodal) body is not parsed: model and stream flag are read from its head,
      // where SDKs put them, without decoding the rest.
      String head = new String(body, 0, 8192, StandardCharsets.UTF_8);
      Matcher m = MODEL_RE.matcher(head);
      if (m.find() && info.model.isEmpty()) {
        info.model = m.group(1);
      }
      info.stream = info.stream || STREAM_RE.matcher(head).find();
      return info;
    }
    JsonNode data;
    try {
      data = JSON.readTree(body);
    } catch (IOException ex) {
      return info;
    }
    if (data == null || !data.isObject()) {
      return info;
    }
    String model = str(data.get("model"));
    if (!model.isEmpty()) {
      info.model = model;
    }
    if (data.path("stream").isBoolean() && data.path("stream").asBoolean()) {
      info.stream = true;
    }
    if (data.path("service_tier").isTextual()) {
      info.serviceTier = data.path("service_tier").asText();
    }
    JsonNode opts = data.path("stream_options");
    if (opts.isObject() && opts.path("include_usage").isBoolean() && opts.path("include_usage").asBoolean()) {
      info.includeUsage = true;
    }
    return info;
  }

  /** What a response said about one call. */
  static final class Usage {
    String responseModel = "";
    String responseId = "";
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
    String finishReason = "";
    String serviceTier = "";
    Double providerCostUsd;
    final List<String> toolCalls = new ArrayList<>();
    String errorType = "";
    // False when the response carried no usage (an aborted stream, a provider that omits it):
    // the buckets are then an estimate or zero.
    boolean hasUsage;
    // Text produced, counted when a stream reports no usage.
    long outputChars;
  }

  // ---- JSON helpers --------------------------------------------------------

  static long num(JsonNode value) {
    if (value == null || value.isNull() || value.isMissingNode()) {
      return 0;
    }
    long n;
    if (value.isNumber()) {
      n = value.asLong();
    } else if (value.isTextual()) {
      try {
        n = Long.parseLong(value.asText().trim());
      } catch (NumberFormatException ex) {
        return 0;
      }
    } else {
      return 0;
    }
    return Math.max(0, n);
  }

  static String str(JsonNode value) {
    return value != null && value.isTextual() ? value.asText() : "";
  }

  private static JsonNode obj(JsonNode value) {
    return value != null && value.isObject() ? value : JSON.createObjectNode();
  }

  private static Iterable<JsonNode> list(JsonNode value) {
    return value != null && value.isArray() ? value : List.of();
  }

  /** The first present, non-null, truthy field of {@code data} (Python's {@code a or b}). */
  private static JsonNode either(JsonNode data, String first, String second) {
    JsonNode a = data.get(first);
    if (truthy(a)) {
      return a;
    }
    return data.get(second);
  }

  private static boolean truthy(JsonNode value) {
    if (value == null || value.isNull() || value.isMissingNode()) {
      return false;
    }
    if (value.isNumber()) {
      return value.asDouble() != 0;
    }
    if (value.isTextual()) {
      return !value.asText().isEmpty();
    }
    if (value.isBoolean()) {
      return value.asBoolean();
    }
    return value.size() > 0;
  }

  static void addTool(Usage u, JsonNode name) {
    String value = str(name);
    if (!value.isEmpty() && !u.toolCalls.contains(value) && u.toolCalls.size() < MAX_TOOL_CALLS) {
      u.toolCalls.add(value);
    }
  }

  static void addTool(Usage u, String name) {
    if (name != null && !name.isEmpty() && !u.toolCalls.contains(name) && u.toolCalls.size() < MAX_TOOL_CALLS) {
      u.toolCalls.add(name);
    }
  }

  // ---- OpenAI and OpenAI-compatible (Azure, Groq, Mistral, OpenRouter, ...) --

  /** {@code prompt_tokens} includes cached and audio input; {@code completion_tokens} includes reasoning and audio output. */
  static void openaiChatUsage(Usage u, JsonNode usage) {
    if (!truthy(usage) || !usage.isObject()) {
      return;
    }
    u.hasUsage = true;
    long prompt = num(either(usage, "prompt_tokens", "input_tokens"));
    long completion = num(either(usage, "completion_tokens", "output_tokens"));
    JsonNode pd = obj(either(usage, "prompt_tokens_details", "input_tokens_details"));
    JsonNode cd = obj(either(usage, "completion_tokens_details", "output_tokens_details"));
    u.cacheRead = Math.min(num(pd.get("cached_tokens")), prompt);
    u.audioIn = Math.min(num(pd.get("audio_tokens")), prompt - u.cacheRead);
    u.input = prompt - u.cacheRead - u.audioIn;
    u.reasoning = Math.min(num(cd.get("reasoning_tokens")), completion);
    u.audioOut = Math.min(num(cd.get("audio_tokens")), completion - u.reasoning);
    u.output = completion - u.reasoning - u.audioOut;
    // OpenRouter reports what it charged.
    JsonNode cost = usage.get("cost");
    if (cost != null && cost.isNumber() && cost.asDouble() >= 0 && Double.isFinite(cost.asDouble())) {
      u.providerCostUsd = cost.asDouble();
    }
  }

  private static void openaiCommon(Usage u, JsonNode data) {
    u.responseId = orElse(str(data.get("id")), u.responseId);
    u.responseModel = orElse(str(data.get("model")), u.responseModel);
    u.serviceTier = orElse(str(data.get("service_tier")), u.serviceTier);
  }

  static void parseOpenaiChat(Usage u, JsonNode data) {
    openaiCommon(u, data);
    for (JsonNode choice : list(data.get("choices"))) {
      choice = obj(choice);
      u.finishReason = orElse(str(choice.get("finish_reason")), u.finishReason);
      JsonNode messageNode = either(choice, "message", "delta");
      JsonNode message = obj(messageNode);
      JsonNode content = truthy(messageNode) ? message.get("content") : choice.get("text");
      if (content != null && content.isTextual()) {
        u.outputChars += content.asText().length();
      }
      for (JsonNode call : list(message.get("tool_calls"))) {
        addTool(u, obj(obj(call).get("function")).get("name"));
      }
    }
    openaiChatUsage(u, data.get("usage"));
  }

  static void parseOpenaiResponses(Usage u, JsonNode data) {
    openaiCommon(u, data);
    String status = str(data.get("status"));
    if (!status.isEmpty()) {
      u.finishReason = status;
    }
    int searches = 0;
    for (JsonNode item : list(data.get("output"))) {
      item = obj(item);
      String kind = str(item.get("type"));
      if (kind.equals("function_call")) {
        addTool(u, item.get("name"));
      } else if (kind.equals("web_search_call")) {
        searches++;
      }
    }
    if (searches > 0) {
      u.units = searches;
      u.unitKind = "web_search_call";
    }
    openaiChatUsage(u, data.get("usage"));
  }

  static void parseOpenaiEmbeddings(Usage u, JsonNode data) {
    openaiCommon(u, data);
    JsonNode usage = data.get("usage");
    if (truthy(usage) && usage.isObject()) {
      u.hasUsage = true;
      u.input = num(either(usage, "prompt_tokens", "total_tokens"));
    }
  }

  static void parseOpenaiImages(Usage u, JsonNode data) {
    int images = data.path("data").isArray() ? data.path("data").size() : 0;
    JsonNode usage = data.get("usage");
    if (truthy(usage) && usage.isObject()) { // gpt-image models bill tokens
      openaiChatUsage(u, usage);
      JsonNode details = obj(usage.get("input_tokens_details"));
      u.imageIn = Math.min(num(details.get("image_tokens")), u.input);
      u.input -= u.imageIn;
    } else if (images > 0) {
      u.hasUsage = true;
      u.units = images;
      u.unitKind = "image";
    }
  }

  // ---- Anthropic (direct, Bedrock and Vertex share the shape) ---------------

  /** {@code input_tokens} already excludes cache reads and writes. */
  static void anthropicUsage(Usage u, JsonNode usage) {
    if (!truthy(usage) || !usage.isObject()) {
      return;
    }
    u.hasUsage = true;
    if (usage.has("input_tokens")) {
      u.input = num(usage.get("input_tokens"));
    }
    if (usage.has("cache_read_input_tokens")) {
      u.cacheRead = num(usage.get("cache_read_input_tokens"));
    }
    JsonNode creation = usage.get("cache_creation");
    if (truthy(creation) && creation.isObject()) {
      u.cacheWrite5m = num(creation.get("ephemeral_5m_input_tokens"));
      u.cacheWrite1h = num(creation.get("ephemeral_1h_input_tokens"));
    } else if (usage.has("cache_creation_input_tokens")) {
      u.cacheWrite5m = num(usage.get("cache_creation_input_tokens"));
    }
    if (usage.has("output_tokens")) {
      u.output = num(usage.get("output_tokens"));
    }
    long searches = num(obj(usage.get("server_tool_use")).get("web_search_requests"));
    if (searches > 0) {
      u.units = searches;
      u.unitKind = "web_search_call";
    }
    u.serviceTier = orElse(str(usage.get("service_tier")), u.serviceTier);
  }

  static void parseAnthropicMessage(Usage u, JsonNode data) {
    u.responseId = orElse(str(data.get("id")), u.responseId);
    u.responseModel = orElse(str(data.get("model")), u.responseModel);
    u.finishReason = orElse(str(data.get("stop_reason")), u.finishReason);
    for (JsonNode block : list(data.get("content"))) {
      block = obj(block);
      String type = str(block.get("type"));
      if (type.equals("tool_use") || type.equals("server_tool_use")) {
        addTool(u, block.get("name"));
      }
      JsonNode text = block.get("text");
      if (text != null && text.isTextual()) {
        u.outputChars += text.asText().length();
      }
    }
    anthropicUsage(u, data.get("usage"));
  }

  /** One stream event; true when it carried generated output. */
  static boolean feedAnthropicEvent(Usage u, JsonNode event) {
    String kind = str(event.get("type"));
    switch (kind) {
      case "message_start" -> parseAnthropicMessage(u, obj(event.get("message")));
      case "message_delta" -> {
        u.finishReason = orElse(str(obj(event.get("delta")).get("stop_reason")), u.finishReason);
        anthropicUsage(u, event.get("usage"));
      }
      case "content_block_start" -> {
        JsonNode block = obj(event.get("content_block"));
        String type = str(block.get("type"));
        if (type.equals("tool_use") || type.equals("server_tool_use")) {
          addTool(u, block.get("name"));
        }
      }
      case "content_block_delta" -> {
        JsonNode delta = obj(event.get("delta"));
        for (String key : new String[] {"text", "thinking", "partial_json"}) {
          JsonNode text = delta.get(key);
          if (text != null && text.isTextual()) {
            u.outputChars += text.asText().length();
          }
        }
        return true;
      }
      case "error" -> u.errorType = errorCode(str(obj(event.get("error")).get("type")), "stream_error");
      default -> {
        // ping, content_block_stop, message_stop: nothing to read
      }
    }
    return false;
  }

  // ---- Gemini (AI Studio and Vertex) -------------------------------------

  /** {@code promptTokenCount} includes cached content; thinking tokens are reported apart from candidates. */
  static void geminiUsage(Usage u, JsonNode usage) {
    if (!truthy(usage) || !usage.isObject()) {
      return;
    }
    u.hasUsage = true;
    long prompt = num(usage.get("promptTokenCount")) + num(usage.get("toolUsePromptTokenCount"));
    u.cacheRead = Math.min(num(usage.get("cachedContentTokenCount")), prompt);
    u.input = prompt - u.cacheRead;
    u.output = num(usage.get("candidatesTokenCount"));
    u.reasoning = num(usage.get("thoughtsTokenCount"));
  }

  /** One response or stream chunk (usage is cumulative); true when it carried generated output. */
  static boolean parseGemini(Usage u, JsonNode data) {
    u.responseId = orElse(str(data.get("responseId")), u.responseId);
    u.responseModel = orElse(str(data.get("modelVersion")), u.responseModel);
    boolean produced = false;
    for (JsonNode cand : list(data.get("candidates"))) {
      cand = obj(cand);
      u.finishReason = orElse(str(cand.get("finishReason")), u.finishReason);
      for (JsonNode part : list(obj(cand.get("content")).get("parts"))) {
        part = obj(part);
        JsonNode call = part.get("functionCall");
        if (truthy(call) && call.isObject()) {
          addTool(u, call.get("name"));
          produced = true;
        }
        String text = str(part.get("text"));
        if (!text.isEmpty()) {
          u.outputChars += text.length();
          produced = true;
        }
      }
    }
    geminiUsage(u, data.get("usageMetadata"));
    return produced;
  }

  // ---- Bedrock (Converse; InvokeModel reports usage in headers) ------------

  /** Bedrock's {@code inputTokens} excludes cache reads and writes. */
  static void converseUsage(Usage u, JsonNode usage) {
    if (!truthy(usage) || !usage.isObject()) {
      return;
    }
    u.hasUsage = true;
    u.input = num(usage.get("inputTokens"));
    u.output = num(usage.get("outputTokens"));
    u.cacheRead = num(usage.get("cacheReadInputTokens"));
    u.cacheWrite5m = num(usage.get("cacheWriteInputTokens"));
  }

  static void parseConverse(Usage u, JsonNode data) {
    converseUsage(u, data.get("usage"));
    u.finishReason = orElse(str(data.get("stopReason")), u.finishReason);
    for (JsonNode block : list(obj(obj(data.get("output")).get("message")).get("content"))) {
      addTool(u, obj(obj(block).get("toolUse")).get("name"));
      String text = str(obj(block).get("text"));
      u.outputChars += text.length();
    }
  }

  /** One ConverseStream event (its JSON payload, named by {@code eventName}); true when it carried output. */
  static boolean feedConverseEvent(Usage u, String eventName, JsonNode data) {
    switch (eventName) {
      case "contentBlockDelta" -> {
        u.outputChars += str(obj(data.get("delta")).get("text")).length();
        return true;
      }
      case "contentBlockStart" -> addTool(u, obj(obj(obj(data.get("start")).get("toolUse"))).get("name"));
      case "messageStop" -> u.finishReason = orElse(str(data.get("stopReason")), u.finishReason);
      case "metadata" -> converseUsage(u, data.get("usage"));
      default -> {
        // messageStart, contentBlockStop
      }
    }
    return false;
  }

  /** One InvokeModelWithResponseStream chunk: the model family's own JSON, plus invocation metrics on the last. */
  static boolean feedInvokeChunk(Usage u, JsonNode data) {
    JsonNode metrics = data.get("amazon-bedrock-invocationMetrics");
    if (metrics != null && metrics.isObject()) {
      u.hasUsage = true;
      u.input = num(metrics.get("inputTokenCount"));
      u.output = num(metrics.get("outputTokenCount"));
    }
    String reason = orElse(str(data.get("stop_reason")), str(obj(data.get("delta")).get("stop_reason")));
    if (!reason.isEmpty()) {
      u.finishReason = reason;
    }
    return true;
  }

  // ---- Others ------------------------------------------------------------

  static boolean parseOllama(Usage u, JsonNode data) {
    u.responseModel = orElse(str(data.get("model")), u.responseModel);
    JsonNode messageNode = data.get("message");
    JsonNode message = obj(messageNode);
    JsonNode text = truthy(messageNode) ? message.get("content") : data.get("response");
    boolean produced = text != null && text.isTextual() && !text.asText().isEmpty();
    if (produced) {
      u.outputChars += text.asText().length();
    }
    for (JsonNode call : list(message.get("tool_calls"))) {
      addTool(u, obj(obj(call).get("function")).get("name"));
    }
    if (truthy(data.get("done"))) {
      u.finishReason = orElse(str(data.get("done_reason")), "stop");
      if (data.has("prompt_eval_count") || data.has("eval_count")) {
        u.hasUsage = true;
        u.input = num(data.get("prompt_eval_count"));
        u.output = num(data.get("eval_count"));
      }
    }
    return produced;
  }

  static void parseCohereChat(Usage u, JsonNode data) {
    u.responseId = orElse(str(data.get("id")), u.responseId);
    u.finishReason = orElse(str(data.get("finish_reason")), u.finishReason);
    for (JsonNode call : list(obj(data.get("message")).get("tool_calls"))) {
      addTool(u, obj(obj(call).get("function")).get("name"));
    }
    JsonNode billed = obj(data.get("usage")).get("billed_units");
    if (truthy(billed) && billed.isObject()) {
      u.hasUsage = true;
      u.input = num(billed.get("input_tokens"));
      u.output = num(billed.get("output_tokens"));
    }
  }

  /** Usage of a complete (non-streamed) response body. */
  static Usage parseBody(String api, JsonNode data) {
    Usage u = new Usage();
    if (data == null) {
      return u;
    }
    if (data.isArray()) { // Gemini's non-SSE stream is a JSON array
      for (JsonNode chunk : data) {
        if (chunk.isObject()) {
          parseOne(u, api, chunk);
        }
      }
      return u;
    }
    if (data.isObject()) {
      parseOne(u, api, data);
    }
    return u;
  }

  /** Applies one body or chunk; true when it carried generated output. */
  private static boolean parseOne(Usage u, String api, JsonNode data) {
    switch (api) {
      case OPENAI_CHAT, OPENAI_COMPLETIONS -> {
        long before = u.outputChars;
        parseOpenaiChat(u, data);
        return u.outputChars > before || !u.toolCalls.isEmpty();
      }
      case OPENAI_RESPONSES -> parseOpenaiResponses(u, data);
      case OPENAI_EMBEDDINGS -> parseOpenaiEmbeddings(u, data);
      case OPENAI_IMAGES -> parseOpenaiImages(u, data);
      case ANTHROPIC_MESSAGES -> parseAnthropicMessage(u, data);
      case GEMINI -> {
        return parseGemini(u, data);
      }
      case GEMINI_EMBED -> u.hasUsage = false; // the embedding APIs return no token counts
      case OLLAMA -> {
        return parseOllama(u, data);
      }
      case COHERE_CHAT -> parseCohereChat(u, data);
      case BEDROCK_CONVERSE -> parseConverse(u, data);
      case BEDROCK_INVOKE -> {
        // InvokeModel's body is the model family's own shape; Anthropic's is the common one.
        if (data.has("usage") && data.path("usage").has("input_tokens")) {
          parseAnthropicMessage(u, data);
        }
      }
      default -> {
        // unknown api: nothing to read
      }
    }
    return false;
  }

  /**
   * Applies one streamed event (SSE {@code data}, an NDJSON line, or a Bedrock event-stream
   * message); true when it carried generated output (time to first token).
   */
  static boolean feedEvent(Usage u, String api, String eventName, JsonNode data) {
    if (data == null || !data.isObject()) {
      return false;
    }
    switch (api) {
      case ANTHROPIC_MESSAGES:
        return feedAnthropicEvent(u, data);
      case OPENAI_RESPONSES: {
        String kind = orElse(str(data.get("type")), eventName);
        switch (kind) {
          case "response.completed", "response.incomplete", "response.failed", "response.created" ->
              parseOpenaiResponses(u, obj(data.get("response")));
          case "response.output_text.delta" -> {
            u.outputChars += str(data.get("delta")).length();
            return true;
          }
          case "response.output_item.added" -> {
            JsonNode item = obj(data.get("item"));
            if (str(item.get("type")).equals("function_call")) {
              addTool(u, item.get("name"));
              return true;
            }
          }
          case "error" -> u.errorType = errorCode(str(data.get("code")), "stream_error");
          default -> {
            // other response.* events carry nothing to count
          }
        }
        return false;
      }
      case BEDROCK_CONVERSE:
        return feedConverseEvent(u, eventName, data);
      case BEDROCK_INVOKE: {
        JsonNode bytes = data.get("bytes");
        if (bytes == null || !bytes.isTextual()) {
          return false;
        }
        try {
          JsonNode chunk = JSON.readTree(java.util.Base64.getDecoder().decode(bytes.asText()));
          return chunk != null && chunk.isObject() && feedInvokeChunk(u, chunk);
        } catch (IOException | IllegalArgumentException ex) {
          return false;
        }
      }
      default:
        break;
    }
    if (data.has("error") && (api.equals(OPENAI_CHAT) || api.equals(OPENAI_COMPLETIONS))
        && !truthy(data.get("choices"))) {
      u.errorType = errorCode(str(obj(data.get("error")).get("type")), "stream_error");
      return false;
    }
    return parseOne(u, api, data);
  }

  /**
   * The one gate every error type passes: a code ({@code [A-Za-z0-9_.:-]}, at most 64 chars), never
   * free text that could quote the request. AWS's {@code "ThrottlingException:http://..."} and
   * {@code "...#ThrottlingException"} forms are cut to the name. Anything else is {@code fallback}.
   */
  public static String errorCode(String raw, String fallback) {
    String value = raw == null ? "" : raw.trim();
    int hash = value.lastIndexOf('#');
    if (hash >= 0) {
      value = value.substring(hash + 1);
    }
    int colon = value.indexOf(':');
    if (colon > 0 && value.contains("://")) {
      value = value.substring(0, colon); // "Name:http://..."
    }
    return !value.isEmpty() && ERROR_CODE_RE.matcher(value).matches() ? value : (fallback == null ? "" : fallback);
  }

  /** The provider's error type from an error response, else one by status. */
  static String errorType(int status, byte[] body) {
    if (body != null && body.length > 0) {
      JsonNode data = null;
      try {
        data = JSON.readTree(body.length > 64 * 1024 ? java.util.Arrays.copyOf(body, 64 * 1024) : body);
      } catch (IOException ex) {
        // not JSON
      }
      if (data != null && data.isArray() && data.size() > 0) {
        data = data.get(0);
      }
      if (data != null && data.isObject()) {
        JsonNode err = data.get("error");
        if (err != null && err.isObject()) {
          String name = errorCode(
              orElse(str(err.get("type")), orElse(str(err.get("code")), str(err.get("status")))), "");
          if (!name.isEmpty()) {
            return name;
          }
        }
        // Bedrock names its errors in __type ("ThrottlingException") or a header.
        String type = errorCode(str(data.get("__type")), "");
        if (!type.isEmpty()) {
          return type;
        }
      }
      // A free-form error message may quote the request: never sent.
    }
    if (status == 429) {
      return "rate_limit_error";
    }
    if (status >= 500) {
      return "server_error";
    }
    return "http_" + status;
  }

  private static String orElse(String value, String fallback) {
    return value == null || value.isEmpty() ? (fallback == null ? "" : fallback) : value;
  }
}
