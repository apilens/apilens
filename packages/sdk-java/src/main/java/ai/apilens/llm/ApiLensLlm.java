package ai.apilens.llm;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensEnv;
import ai.apilens.Redactor;
import ai.apilens.TraceContext;
import ai.apilens.internal.Strings;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Callable;

/**
 * LLM call capture (ADR 0011).
 *
 * <p>Calls the app makes to an LLM provider (OpenAI, Azure OpenAI, Anthropic, Gemini, Vertex,
 * Bedrock, Mistral, Groq, OpenRouter, a LiteLLM proxy, Ollama, ...) are read on the outbound HTTP
 * clients the SDK instruments (RestTemplate/RestClient, WebClient, {@code java.net.http.HttpClient},
 * OkHttp) and sent to {@code POST /v1/llm-calls} with their tokens, model, latency and the
 * endpoint and consumer of the request that made them. Calls are never sampled. Prompts and
 * completions are read only when {@code captureLlmContent} is on (off by default): then the
 * messages and the reply of chat-like calls are sent with the call (media replaced by markers,
 * secrets redacted, capped), for sampled-in requests only. They are never logged.
 *
 * <p>The Spring Boot auto-configuration turns this on. Code outside Spring (a worker, a script)
 * calls {@link #instrument(ApiLensClient)} itself, once.
 */
public final class ApiLensLlm {
  private ApiLensLlm() {}

  /**
   * Captures the LLM calls this process makes, sent with {@code client}. A no-op when the
   * client's {@code captureLlmCalls} is off (env {@code APILENS_CAPTURE_LLM_CALLS=false}). Calling
   * it again replaces the client.
   */
  public static void instrument(ApiLensClient client) {
    instrument(client, "", "");
  }

  /** {@link #instrument(ApiLensClient)} for calls outside a request sent as {@code appId} in {@code environment}. */
  public static void instrument(ApiLensClient client, String appId, String environment) {
    List<String> fields;
    try {
      fields = ApiLensEnv.system().list("APILENS_REDACT_BODY_FIELDS");
    } catch (RuntimeException ex) {
      fields = null;
    }
    instrument(client, appId, environment, fields);
  }

  /**
   * {@link #instrument(ApiLensClient, String, String)} with the app's extra body-field patterns
   * ({@code redact-body-fields}), applied on top of the built-in ones to the JSON tool arguments
   * and tool results of captured content ({@code captureLlmContent}). A pattern that is not a
   * valid regex leaves only the built-in ones.
   */
  public static void instrument(ApiLensClient client, String appId, String environment, List<String> redactBodyFields) {
    if (client == null || !client.config().captureLlmCalls()) {
      return;
    }
    Redactor redactor;
    try {
      redactor = new Redactor(List.of(), List.of(), redactBodyFields == null ? List.of() : redactBodyFields);
    } catch (RuntimeException ex) {
      redactor = new Redactor();
    }
    Map<String, String> hosts = new LinkedHashMap<>();
    client.config().llmHosts().forEach((host, provider) -> {
      if (!Strings.isBlank(host) && !Strings.isBlank(provider)) {
        hosts.put(host.trim().toLowerCase(Locale.ROOT), provider.trim().toLowerCase(Locale.ROOT));
      }
    });
    LlmContext.setRecorder(new LlmContext.Recorder(client,
        Strings.firstNonBlank(appId, client.config().appId()),
        Strings.firstNonBlank(environment, client.config().environment()),
        Map.copyOf(hosts), redactor));
  }

  /** Stops capturing LLM calls (tests; an app shutting its client down). */
  public static void uninstrument() {
    LlmContext.setRecorder(null);
  }

  /** Stops capturing only when {@code client} is the one capturing. */
  public static void uninstrument(ApiLensClient client) {
    LlmContext.Recorder rec = LlmContext.recorder();
    if (rec != null && rec.client() == client) {
      LlmContext.setRecorder(null);
    }
  }

  /** True while LLM calls are captured. */
  public static boolean isInstrumented() {
    return LlmHttp.enabled();
  }

  /**
   * Attributes the LLM calls made on this thread until the scope closes to a background job:
   *
   * <pre>{@code
   * try (var job = ApiLensLlm.job("nightly_digest")) {
   *   summariseEverything();
   * }
   * }</pre>
   *
   * <p>The job shows as "Background · nightly_digest" next to the endpoints. Inside a request the
   * request still wins: its endpoint is what made the call.
   */
  public static LlmContext.Scope job(String name) {
    return LlmContext.job(name);
  }

  /** Runs {@code task} as the job {@code name}. */
  public static void job(String name, Runnable task) {
    try (LlmContext.Scope ignored = LlmContext.job(name)) {
      task.run();
    }
  }

  /** Runs {@code task} as the job {@code name} and returns its result. */
  public static <T> T job(String name, Callable<T> task) throws Exception {
    try (LlmContext.Scope ignored = LlmContext.job(name)) {
      return task.call();
    }
  }

  /**
   * Groups the LLM calls of the current request (or, outside one, of this thread) into one
   * conversation: a chat session or an agent run, across requests.
   */
  public static void setConversation(String conversationId) {
    LlmContext.setConversation(null, conversationId);
  }

  /** {@link #setConversation(String)} for the request of {@code trace} (WebFlux: {@code ApiLensWebFilter.traceContext(exchange)}). */
  public static void setConversation(TraceContext trace, String conversationId) {
    LlmContext.setConversation(trace, conversationId);
  }

  /** Names the agent making the LLM calls of the current request (or, outside one, of this thread). */
  public static void setAgent(String name) {
    LlmContext.setAgent(null, name);
  }

  /** {@link #setAgent(String)} for the request of {@code trace}. */
  public static void setAgent(TraceContext trace, String name) {
    LlmContext.setAgent(trace, name);
  }

  /**
   * Runs with the attribution a queued task carried over from the request that enqueued it
   * (integrations with a job queue): {@code trace_id}, {@code consumer_id} and {@code
   * conversation_id}. Calls inside are attributed {@code propagated}.
   */
  public static LlmContext.Scope propagated(Map<String, String> carried) {
    Map<String, String> clean = new LinkedHashMap<>();
    if (carried != null) {
      for (String key : new String[] {"trace_id", "consumer_id", "conversation_id"}) {
        String value = Strings.clean(carried.get(key));
        if (!value.isEmpty()) {
          clean.put(key, value.length() > 256 ? value.substring(0, 256) : value);
        }
      }
    }
    return LlmContext.propagated(clean);
  }
}
