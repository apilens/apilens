package ai.apilens;

import ai.apilens.internal.Strings;
import java.time.Duration;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;

/** Runtime configuration for {@link ApiLensClient}. */
public final class ApiLensConfig {
  /** Smallest accepted {@code maxBatchBytes}. */
  public static final int MIN_BATCH_BYTES = 1024;
  /**
   * Shortest accepted {@code heartbeatInterval}: ingest answers 429 to two heartbeats of one
   * instance less than 10 seconds apart.
   */
  public static final Duration MIN_HEARTBEAT_INTERVAL = Duration.ofSeconds(10);
  /** Env kill switch: {@code APILENS_SEND_HEARTBEAT=false} never sends a heartbeat. */
  public static final String ENV_SEND_HEARTBEAT = "APILENS_SEND_HEARTBEAT";
  /** Env kill switch: {@code APILENS_SEND_METADATA=false} never sends the app metadata report. */
  public static final String ENV_SEND_METADATA = "APILENS_SEND_METADATA";
  /** First app-name fallback when {@code appId} is not set in code. */
  public static final String ENV_APP_ID = "APILENS_APP_ID";
  /** Second app-name fallback: the OpenTelemetry service name. */
  public static final String ENV_OTEL_SERVICE_NAME = "OTEL_SERVICE_NAME";
  /** {@link #appIdSource()} of a value set with {@link Builder#appId}. */
  public static final String APP_ID_SOURCE_CONFIG = "appId";
  /** {@link #maxRetries()} value meaning no attempt cap: only {@link #maxRetryDuration()} applies. */
  public static final int UNLIMITED_RETRIES = -1;
  /** Default {@link #maxRetryDuration()}: a failed batch is retried for up to 5 minutes (D7). */
  public static final Duration DEFAULT_MAX_RETRY_DURATION = Duration.ofSeconds(300);
  /** Env kill switch: {@code APILENS_CAPTURE_RESOURCES=false} never samples runtime resources. */
  public static final String ENV_CAPTURE_RESOURCES = "APILENS_CAPTURE_RESOURCES";
  /** Env switch: {@code APILENS_CAPTURE_PROCESS_LIST=false} never lists the container's processes. */
  public static final String ENV_CAPTURE_PROCESS_LIST = "APILENS_CAPTURE_PROCESS_LIST";
  /** Env kill switch: {@code APILENS_CAPTURE_DEPENDENCIES=false} never counts dependency calls. */
  public static final String ENV_CAPTURE_DEPENDENCIES = "APILENS_CAPTURE_DEPENDENCIES";
  /** Env kill switch: {@code APILENS_KEEP_SLOW_TRACES=false} never keeps a slow request's spans. */
  public static final String ENV_KEEP_SLOW_TRACES = "APILENS_KEEP_SLOW_TRACES";
  /** Env kill switch: {@code APILENS_CAPTURE_LLM_CALLS=false} never captures LLM calls. */
  public static final String ENV_CAPTURE_LLM_CALLS = "APILENS_CAPTURE_LLM_CALLS";
  /**
   * Opt-in: {@code APILENS_CAPTURE_LLM_CONTENT=true} sends the prompt messages and the reply of
   * chat-like LLM calls (redacted and capped) when the code does not set {@code captureLlmContent}.
   */
  public static final String ENV_CAPTURE_LLM_CONTENT = "APILENS_CAPTURE_LLM_CONTENT";
  /** Default and shortest {@link #resourcesInterval()}. */
  public static final Duration MIN_RESOURCES_INTERVAL = Duration.ofSeconds(15);
  /** Default {@link #shutdownTimeout()}. */
  public static final Duration DEFAULT_SHUTDOWN_TIMEOUT = Duration.ofSeconds(5);

  private final String apiKey;
  private final String projectSlug;
  private final String appId;
  private final String appIdSource;
  private final String baseUrl;
  private final String ingestPath;
  private final String spansPath;
  private final String logsPath;
  private final String llmCallsPath;
  private final String environment;
  private final String release;
  private final String commit;
  private final int batchSize;
  private final Duration flushInterval;
  private final Duration timeout;
  private final boolean verifyTls;
  private final String caBundlePath;
  private final int maxQueueSize;
  private final long maxQueueBytes;
  private final int maxBatchBytes;
  private final boolean compress;
  private final int maxRetries;
  private final Duration maxRetryDuration;
  private final Duration retryBackoffBase;
  private final Duration retryBackoffMax;
  private final boolean enabled;
  private final String userAgent;
  private final boolean sendHeartbeat;
  private final String heartbeatPath;
  private final Duration heartbeatInterval;
  private final boolean sendMetadata;
  private final String metadataPath;
  private final boolean registerShutdownHook;
  private final Duration shutdownTimeout;
  private final boolean captureResources;
  private final Duration resourcesInterval;
  private final boolean captureProcessList;
  private final boolean captureDependencies;
  private final boolean keepSlowTraces;
  private final boolean captureLlmCalls;
  private final boolean captureLlmContent;
  private final Map<String, String> llmHosts;

  private ApiLensConfig(Builder builder) {
    this.apiKey = Strings.clean(builder.apiKey);
    this.projectSlug = Strings.clean(builder.projectSlug);
    // Optional app name: code > APILENS_APP_ID > OTEL_SERVICE_NAME > "" (the project's default
    // app). Free-form ("Orders API" is fine); the server normalizes it to a slug.
    String[] app = resolveAppId(builder.appId, builder.env);
    this.appId = app[0];
    this.appIdSource = app[1];
    this.baseUrl = Strings.firstNonBlank(builder.baseUrl, "https://ingest.apilens.ai/v1");
    this.ingestPath = Strings.firstNonBlank(builder.ingestPath, "requests");
    this.spansPath = Strings.firstNonBlank(builder.spansPath, "traces");
    this.logsPath = Strings.firstNonBlank(builder.logsPath, "logs");
    this.llmCallsPath = Strings.firstNonBlank(builder.llmCallsPath, "llm-calls");
    this.environment = Strings.firstNonBlank(builder.environment, "production");
    this.release = Strings.firstNonBlank(builder.release, detectRelease());
    this.commit = Strings.firstNonBlank(builder.commit, detectCommit());
    this.batchSize = builder.batchSize;
    this.flushInterval = builder.flushInterval;
    this.timeout = builder.timeout;
    this.verifyTls = builder.verifyTls;
    this.caBundlePath = Strings.clean(builder.caBundlePath);
    this.maxQueueSize = builder.maxQueueSize;
    this.maxQueueBytes = builder.maxQueueBytes;
    this.maxBatchBytes = builder.maxBatchBytes;
    this.compress = builder.compress;
    this.maxRetries = builder.maxRetries;
    this.maxRetryDuration = builder.maxRetryDuration;
    this.retryBackoffBase = builder.retryBackoffBase;
    this.retryBackoffMax = builder.retryBackoffMax;
    this.enabled = builder.enabled;
    this.userAgent = Strings.firstNonBlank(builder.userAgent, "apilens-java-sdk/" + ApiLensVersion.VERSION);
    this.sendHeartbeat = builder.sendHeartbeat;
    this.heartbeatPath = Strings.firstNonBlank(builder.heartbeatPath, "heartbeat");
    this.heartbeatInterval = builder.heartbeatInterval;
    this.sendMetadata = builder.sendMetadata;
    this.metadataPath = Strings.firstNonBlank(builder.metadataPath, "metadata");
    this.registerShutdownHook = builder.registerShutdownHook;
    this.shutdownTimeout = builder.shutdownTimeout;
    this.captureResources = builder.captureResources;
    this.resourcesInterval = builder.resourcesInterval.compareTo(MIN_RESOURCES_INTERVAL) < 0
        ? MIN_RESOURCES_INTERVAL
        : builder.resourcesInterval;
    this.captureProcessList = builder.captureProcessList;
    this.captureDependencies = builder.captureDependencies;
    this.keepSlowTraces = builder.keepSlowTraces;
    this.captureLlmCalls = builder.captureLlmCalls;
    // Explicit (code, Spring property) > env APILENS_CAPTURE_LLM_CONTENT > off.
    this.captureLlmContent = builder.captureLlmContent != null
        ? builder.captureLlmContent
        : envOptIn(builder.env, ENV_CAPTURE_LLM_CONTENT);
    this.llmHosts = Map.copyOf(builder.llmHosts);
  }

  public static Builder builder() {
    return new Builder();
  }

  /**
   * A config read from the {@code APILENS_*} environment variables, for apps without Spring Boot.
   *
   * @throws IllegalArgumentException naming the variable when a value cannot be parsed
   */
  public static ApiLensConfig fromEnv() {
    return builderFromEnv().build();
  }

  /** {@link #fromEnv()} over a fixed map of variables. */
  public static ApiLensConfig fromEnv(Map<String, String> variables) {
    return builderFromEnv(variables).build();
  }

  /**
   * A builder pre-filled from the {@code APILENS_*} environment variables. Setters called on it
   * afterwards win, so the precedence is explicit &gt; env &gt; default.
   */
  public static Builder builderFromEnv() {
    return builderFromEnv(ApiLensEnv.system());
  }

  /** {@link #builderFromEnv()} over a fixed map of variables. */
  public static Builder builderFromEnv(Map<String, String> variables) {
    return builderFromEnv(ApiLensEnv.of(variables));
  }

  static Builder builderFromEnv(ApiLensEnv env) {
    Builder builder = builder();
    set(env.string("APILENS_API_KEY"), builder::apiKey);
    set(env.string("APILENS_PROJECT_SLUG"), builder::projectSlug);
    // APILENS_APP_ID (then OTEL_SERVICE_NAME) is the appId fallback, resolved in build().
    builder.env = env;
    set(env.string("APILENS_BASE_URL"), builder::baseUrl);
    set(env.string("APILENS_ENVIRONMENT"), builder::environment);
    set(env.bool("APILENS_ENABLED"), builder::enabled);
    set(env.integer("APILENS_BATCH_SIZE"), builder::batchSize);
    set(env.seconds("APILENS_FLUSH_INTERVAL"), builder::flushInterval);
    set(env.seconds("APILENS_TIMEOUT"), builder::timeout);
    set(env.bool("APILENS_VERIFY_TLS"), builder::verifyTls);
    set(env.string("APILENS_CA_BUNDLE_PATH"), builder::caBundlePath);
    set(env.integer("APILENS_MAX_QUEUE_SIZE"), builder::maxQueueSize);
    set(env.longValue("APILENS_MAX_QUEUE_BYTES"), builder::maxQueueBytes);
    set(env.integer("APILENS_MAX_BATCH_BYTES"), builder::maxBatchBytes);
    set(env.bool("APILENS_COMPRESS"), builder::compress);
    set(env.integer("APILENS_MAX_RETRIES"), builder::maxRetries);
    set(env.seconds("APILENS_MAX_RETRY_SECONDS"), builder::maxRetryDuration);
    set(env.seconds("APILENS_SHUTDOWN_TIMEOUT"), builder::shutdownTimeout);
    set(env.bool(ENV_CAPTURE_RESOURCES), builder::captureResources);
    set(env.seconds("APILENS_RESOURCES_INTERVAL"), builder::resourcesInterval);
    set(env.bool(ENV_CAPTURE_PROCESS_LIST), builder::captureProcessList);
    set(env.bool(ENV_CAPTURE_DEPENDENCIES), builder::captureDependencies);
    set(env.bool(ENV_KEEP_SLOW_TRACES), builder::keepSlowTraces);
    set(env.bool(ENV_CAPTURE_LLM_CALLS), builder::captureLlmCalls);
    set(env.bool(ENV_CAPTURE_LLM_CONTENT), builder::captureLlmContent);
    return builder;
  }

  private static <T> void set(T value, Consumer<T> setter) {
    if (value != null) {
      setter.accept(value);
    }
  }

  public String apiKey() {
    return apiKey;
  }

  public String projectSlug() {
    return projectSlug;
  }

  /**
   * The app the records belong to: the {@code appId} set in code, else {@code APILENS_APP_ID},
   * else {@code OTEL_SERVICE_NAME}, else {@code ""} (the server uses the project's default app).
   */
  public String appId() {
    return appId;
  }

  /**
   * Where {@link #appId()} came from: {@code "appId"}, {@code "APILENS_APP_ID"}, {@code
   * "OTEL_SERVICE_NAME"}, or {@code ""} when no app name is configured.
   */
  public String appIdSource() {
    return appIdSource;
  }

  /** {@code {appId, source}} for an explicit value over the given environment. */
  static String[] resolveAppId(String explicit, ApiLensEnv env) {
    String fromEnv = env.string(ENV_APP_ID);
    String fromCode = Strings.clean(explicit);
    if (!fromCode.isEmpty()) {
      // Spring Boot binds APILENS_APP_ID to apilens.app-id itself; report it as the env var.
      return new String[] {fromCode, fromCode.equals(fromEnv) ? ENV_APP_ID : APP_ID_SOURCE_CONFIG};
    }
    if (fromEnv != null) {
      return new String[] {fromEnv, ENV_APP_ID};
    }
    String otel = env.string(ENV_OTEL_SERVICE_NAME);
    if (otel != null) {
      return new String[] {otel, ENV_OTEL_SERVICE_NAME};
    }
    return new String[] {"", ""};
  }

  /** The startup log line describing {@link #appId()} and {@link #appIdSource()}. */
  public String describeAppChoice() {
    if (appId.isEmpty()) {
      return "APILens: no app name configured; data goes to the project's default app"
          + " (set app_id, APILENS_APP_ID or OTEL_SERVICE_NAME)";
    }
    return "APILens: app \"" + appId + "\" (from " + appIdSource + ")";
  }

  public String baseUrl() {
    return baseUrl;
  }

  public String ingestPath() {
    return ingestPath;
  }

  public String spansPath() {
    return spansPath;
  }

  public String logsPath() {
    return logsPath;
  }

  /** LLM call batch path ({@code POST /v1/llm-calls}), relative to the base URL. */
  public String llmCallsPath() {
    return llmCallsPath;
  }

  public String environment() {
    return environment;
  }

  public String release() {
    return release;
  }

  public String commit() {
    return commit;
  }

  public int batchSize() {
    return batchSize;
  }

  public Duration flushInterval() {
    return flushInterval;
  }

  public Duration timeout() {
    return timeout;
  }

  public boolean verifyTls() {
    return verifyTls;
  }

  public String caBundlePath() {
    return caBundlePath;
  }

  public int maxQueueSize() {
    return maxQueueSize;
  }

  /** Estimated bytes all three queues (requests, spans, logs) may hold together. */
  public long maxQueueBytes() {
    return maxQueueBytes;
  }

  /** Upper bound on one ingest request body (uncompressed JSON). */
  public int maxBatchBytes() {
    return maxBatchBytes;
  }

  /** Whether batch bodies are gzipped ({@code Content-Encoding: gzip}). */
  public boolean compress() {
    return compress;
  }

  /**
   * Cap on retry attempts of one failed batch; {@link #UNLIMITED_RETRIES} (the default) leaves
   * only {@link #maxRetryDuration()}.
   */
  public int maxRetries() {
    return maxRetries;
  }

  /**
   * How long a batch that failed with 408/429/5xx or a network error is retried (with backoff)
   * before it is dropped as {@code retries_exhausted}; default 300 seconds.
   */
  public Duration maxRetryDuration() {
    return maxRetryDuration;
  }

  /**
   * Whether the client registers a JVM shutdown hook that flushes the queues (bounded by {@link
   * #shutdownTimeout()}) when the JVM exits without {@link ApiLensClient#close()}. On by default;
   * the Spring Boot auto-configuration turns it off because Spring closes the client itself.
   */
  public boolean registerShutdownHook() {
    return registerShutdownHook;
  }

  /** Upper bound on the flush done by {@link ApiLensClient#shutdown()} and the shutdown hook. */
  public Duration shutdownTimeout() {
    return shutdownTimeout;
  }

  public Duration retryBackoffBase() {
    return retryBackoffBase;
  }

  public Duration retryBackoffMax() {
    return retryBackoffMax;
  }

  public boolean enabled() {
    return enabled;
  }

  public String userAgent() {
    return userAgent;
  }

  /**
   * Whether {@code POST /v1/heartbeat} is sent (on start, every {@link #heartbeatInterval()} and
   * on shutdown). False when the builder turned it off or env {@code APILENS_SEND_HEARTBEAT} is
   * false.
   */
  public boolean sendHeartbeat() {
    return sendHeartbeat && envEnabled(ENV_SEND_HEARTBEAT);
  }

  public String heartbeatPath() {
    return heartbeatPath;
  }

  /** Time between two heartbeats; at least {@link #MIN_HEARTBEAT_INTERVAL}. */
  public Duration heartbeatInterval() {
    return heartbeatInterval;
  }

  /**
   * Whether the app metadata report ({@code POST /v1/metadata}) is sent once per process start.
   * False when the builder turned it off or env {@code APILENS_SEND_METADATA} is false.
   */
  public boolean sendMetadata() {
    return sendMetadata && envEnabled(ENV_SEND_METADATA);
  }

  public String metadataPath() {
    return metadataPath;
  }

  /**
   * Whether CPU, memory, container and JVM resources are sampled (every {@link
   * #resourcesInterval()}) and sent in the heartbeat's {@code resources} block. False when the
   * builder turned it off or env {@code APILENS_CAPTURE_RESOURCES} is false.
   */
  public boolean captureResources() {
    return captureResources && envEnabled(ENV_CAPTURE_RESOURCES);
  }

  /** Time between two resource samples; at least {@link #MIN_RESOURCES_INTERVAL}. */
  public Duration resourcesInterval() {
    return resourcesInterval;
  }

  /**
   * Whether the top processes of the SDK's own container (pid, ppid, name, CPU, RSS; never
   * command lines or environments) are sent with the resources. False when the builder turned
   * it off or env {@code APILENS_CAPTURE_PROCESS_LIST} is false.
   */
  public boolean captureProcessList() {
    return captureProcessList && envEnabled(ENV_CAPTURE_PROCESS_LIST);
  }

  /**
   * Whether every database statement and outbound HTTP call a request makes is counted per
   * dependency (system, database or host, operation) and sent on the request record as {@code
   * deps} (ADR 0012). Never sampled, so time per dependency is exact at any {@code sampleRate}.
   * Needs span capture. False when the builder turned it off or env {@code
   * APILENS_CAPTURE_DEPENDENCIES} is false.
   */
  public boolean captureDependencies() {
    return captureDependencies && envEnabled(ENV_CAPTURE_DEPENDENCIES);
  }

  /**
   * Whether a request slower than twice its endpoint's recent p95, and slower than 1 s, keeps its
   * spans even when sampling dropped its detail. Its headers and bodies stay dropped. False when
   * the builder turned it off or env {@code APILENS_KEEP_SLOW_TRACES} is false.
   */
  public boolean keepSlowTraces() {
    return keepSlowTraces && envEnabled(ENV_KEEP_SLOW_TRACES);
  }

  /**
   * Whether calls to LLM providers are captured (ADR 0011): tokens, model, latency and the
   * endpoint and consumer that made them, never prompts or completions. False when the builder
   * turned it off or env {@code APILENS_CAPTURE_LLM_CALLS} is false.
   */
  public boolean captureLlmCalls() {
    return captureLlmCalls && envEnabled(ENV_CAPTURE_LLM_CALLS);
  }

  /**
   * Whether the prompt messages and the reply of chat-like LLM calls are sent with the call
   * record (P8.2; off by default). Base64 media become size and hash markers, emails and API keys
   * are redacted, JSON tool arguments get the body-field rules, and each call is capped. The
   * content follows the request's sample decision; the call record itself is always sent. Set by
   * {@link Builder#captureLlmContent}, else env {@code APILENS_CAPTURE_LLM_CONTENT}.
   */
  public boolean captureLlmContent() {
    return captureLlmContent && captureLlmCalls();
  }

  /** Extra hosts read as LLM calls ({@code "llm-gateway.internal:4000" -> "litellm"}). */
  public Map<String, String> llmHosts() {
    return llmHosts;
  }

  /** True when {@code name} is set to a true value ({@code 1/true/yes/on}); anything else is off. */
  private static boolean envOptIn(ApiLensEnv env, String name) {
    try {
      Boolean value = (env == null ? ApiLensEnv.system() : env).bool(name);
      return value != null && value;
    } catch (IllegalArgumentException ex) {
      return false;
    }
  }

  private static boolean envEnabled(String name) {
    String raw = Strings.clean(System.getenv(name)).toLowerCase(Locale.ROOT);
    return !(raw.equals("false") || raw.equals("0") || raw.equals("no") || raw.equals("off"));
  }

  private static String detectRelease() {
    return Strings.clean(System.getenv("APILENS_RELEASE"));
  }

  private static String detectCommit() {
    for (String name : new String[] {"APILENS_COMMIT", "GIT_COMMIT", "SOURCE_VERSION", "RENDER_GIT_COMMIT"}) {
      String value = Strings.clean(System.getenv(name));
      if (!value.isEmpty()) {
        return value;
      }
    }
    return "";
  }

  public static final class Builder {
    private String apiKey = "";
    private String projectSlug = "";
    private String appId = "";
    private String baseUrl = "";
    private String ingestPath = "";
    private String spansPath = "";
    private String logsPath = "";
    private String llmCallsPath = "";
    private String environment = "";
    private String release = "";
    private String commit = "";
    private int batchSize = 200;
    private Duration flushInterval = Duration.ofSeconds(3);
    private Duration timeout = Duration.ofSeconds(5);
    private boolean verifyTls = true;
    private String caBundlePath = "";
    private int maxQueueSize = 10_000;
    private long maxQueueBytes = 64L * 1024 * 1024;
    private int maxBatchBytes = 4 * 1024 * 1024;
    private boolean compress = true;
    private int maxRetries = UNLIMITED_RETRIES;
    private Duration maxRetryDuration = DEFAULT_MAX_RETRY_DURATION;
    private boolean registerShutdownHook = true;
    private Duration shutdownTimeout = DEFAULT_SHUTDOWN_TIMEOUT;
    private Duration retryBackoffBase = Duration.ofMillis(250);
    private Duration retryBackoffMax = Duration.ofSeconds(5);
    private boolean enabled = true;
    private String userAgent = "";
    private boolean sendHeartbeat = true;
    private String heartbeatPath = "";
    private Duration heartbeatInterval = Duration.ofSeconds(60);
    private boolean sendMetadata = true;
    private String metadataPath = "";
    private boolean captureResources = true;
    private Duration resourcesInterval = MIN_RESOURCES_INTERVAL;
    private boolean captureProcessList = true;
    private boolean captureDependencies = true;
    private boolean keepSlowTraces = true;
    private boolean captureLlmCalls = true;
    // null: not set in code; env APILENS_CAPTURE_LLM_CONTENT decides.
    private Boolean captureLlmContent;
    private Map<String, String> llmHosts = Map.of();
    /** Where the appId fallbacks are read from. */
    private ApiLensEnv env = ApiLensEnv.system();

    private Builder() {}

    public Builder apiKey(String apiKey) {
      this.apiKey = apiKey;
      return this;
    }

    public Builder projectSlug(String projectSlug) {
      this.projectSlug = projectSlug;
      return this;
    }

    /**
     * App name, free-form (e.g. {@code "Orders API"}; the server slugifies it). Optional: blank
     * falls back to {@code APILENS_APP_ID}, then {@code OTEL_SERVICE_NAME}, then the project's
     * default app.
     */
    public Builder appId(String appId) {
      this.appId = appId;
      return this;
    }

    public Builder baseUrl(String baseUrl) {
      this.baseUrl = baseUrl;
      return this;
    }

    public Builder ingestPath(String ingestPath) {
      this.ingestPath = ingestPath;
      return this;
    }

    public Builder spansPath(String spansPath) {
      this.spansPath = spansPath;
      return this;
    }

    public Builder logsPath(String logsPath) {
      this.logsPath = logsPath;
      return this;
    }

    /** LLM call batch path; default {@code llm-calls}. */
    public Builder llmCallsPath(String llmCallsPath) {
      this.llmCallsPath = llmCallsPath;
      return this;
    }

    public Builder environment(String environment) {
      this.environment = environment;
      return this;
    }

    public Builder release(String release) {
      this.release = release;
      return this;
    }

    public Builder commit(String commit) {
      this.commit = commit;
      return this;
    }

    public Builder batchSize(int batchSize) {
      this.batchSize = batchSize;
      return this;
    }

    public Builder flushInterval(Duration flushInterval) {
      this.flushInterval = flushInterval == null ? Duration.ofSeconds(3) : flushInterval;
      return this;
    }

    public Builder timeout(Duration timeout) {
      this.timeout = timeout == null ? Duration.ofSeconds(5) : timeout;
      return this;
    }

    public Builder verifyTls(boolean verifyTls) {
      this.verifyTls = verifyTls;
      return this;
    }

    public Builder caBundlePath(String caBundlePath) {
      this.caBundlePath = caBundlePath;
      return this;
    }

    public Builder maxQueueSize(int maxQueueSize) {
      this.maxQueueSize = maxQueueSize;
      return this;
    }

    public Builder maxQueueBytes(long maxQueueBytes) {
      this.maxQueueBytes = maxQueueBytes;
      return this;
    }

    public Builder maxBatchBytes(int maxBatchBytes) {
      this.maxBatchBytes = maxBatchBytes;
      return this;
    }

    public Builder compress(boolean compress) {
      this.compress = compress;
      return this;
    }

    /** Cap on retry attempts; default {@link ApiLensConfig#UNLIMITED_RETRIES} (window only). */
    public Builder maxRetries(int maxRetries) {
      this.maxRetries = maxRetries;
      return this;
    }

    /** How long a failed batch is retried before it is dropped; default 300 seconds. */
    public Builder maxRetryDuration(Duration maxRetryDuration) {
      this.maxRetryDuration = maxRetryDuration == null ? DEFAULT_MAX_RETRY_DURATION : maxRetryDuration;
      return this;
    }

    /** Register a JVM shutdown hook that flushes on exit; on by default. */
    public Builder registerShutdownHook(boolean registerShutdownHook) {
      this.registerShutdownHook = registerShutdownHook;
      return this;
    }

    /** Upper bound on the shutdown flush; default 5 seconds. */
    public Builder shutdownTimeout(Duration shutdownTimeout) {
      this.shutdownTimeout = shutdownTimeout == null ? DEFAULT_SHUTDOWN_TIMEOUT : shutdownTimeout;
      return this;
    }

    public Builder retryBackoffBase(Duration retryBackoffBase) {
      this.retryBackoffBase = retryBackoffBase == null ? Duration.ofMillis(250) : retryBackoffBase;
      return this;
    }

    public Builder retryBackoffMax(Duration retryBackoffMax) {
      this.retryBackoffMax = retryBackoffMax == null ? Duration.ofSeconds(5) : retryBackoffMax;
      return this;
    }

    public Builder enabled(boolean enabled) {
      this.enabled = enabled;
      return this;
    }

    public Builder userAgent(String userAgent) {
      this.userAgent = userAgent;
      return this;
    }

    /** Send {@code POST /v1/heartbeat}; on by default. */
    public Builder sendHeartbeat(boolean sendHeartbeat) {
      this.sendHeartbeat = sendHeartbeat;
      return this;
    }

    public Builder heartbeatPath(String heartbeatPath) {
      this.heartbeatPath = heartbeatPath;
      return this;
    }

    /** Time between heartbeats; default 60 seconds, at least 10 seconds. */
    public Builder heartbeatInterval(Duration heartbeatInterval) {
      this.heartbeatInterval = heartbeatInterval == null ? Duration.ofSeconds(60) : heartbeatInterval;
      return this;
    }

    /** Send the app metadata report ({@code POST /v1/metadata}); on by default. */
    public Builder sendMetadata(boolean sendMetadata) {
      this.sendMetadata = sendMetadata;
      return this;
    }

    public Builder metadataPath(String metadataPath) {
      this.metadataPath = metadataPath;
      return this;
    }

    /** Sample runtime resources and send them with the heartbeat; on by default. */
    public Builder captureResources(boolean captureResources) {
      this.captureResources = captureResources;
      return this;
    }

    /** Time between resource samples; default and minimum 15 seconds (shorter is raised to 15 s). */
    public Builder resourcesInterval(Duration resourcesInterval) {
      this.resourcesInterval = resourcesInterval == null ? MIN_RESOURCES_INTERVAL : resourcesInterval;
      return this;
    }

    /** List the top processes of the SDK's own container (Linux); on by default. */
    public Builder captureProcessList(boolean captureProcessList) {
      this.captureProcessList = captureProcessList;
      return this;
    }

    /** Count every database and outbound HTTP call per dependency (never sampled); on by default. */
    public Builder captureDependencies(boolean captureDependencies) {
      this.captureDependencies = captureDependencies;
      return this;
    }

    /** Keep the spans of a slow request that sampling dropped; on by default. */
    public Builder keepSlowTraces(boolean keepSlowTraces) {
      this.keepSlowTraces = keepSlowTraces;
      return this;
    }

    /** Capture calls to LLM providers (never sampled); on by default. */
    public Builder captureLlmCalls(boolean captureLlmCalls) {
      this.captureLlmCalls = captureLlmCalls;
      return this;
    }

    /**
     * Send the prompt messages and the reply of chat-like LLM calls (redacted, media replaced by
     * markers, capped), only for requests that are sampled in; off by default. Wins over env
     * {@code APILENS_CAPTURE_LLM_CONTENT}.
     */
    public Builder captureLlmContent(boolean captureLlmContent) {
      this.captureLlmContent = captureLlmContent;
      return this;
    }

    /**
     * Extra hosts to read as LLM calls, host (with {@code :port} when not the default) to
     * provider name: a gateway or a self-hosted model server. The path picks the API shape.
     */
    public Builder llmHosts(Map<String, String> llmHosts) {
      this.llmHosts = llmHosts == null ? Map.of() : Map.copyOf(llmHosts);
      return this;
    }

    public ApiLensConfig build() {
      if (batchSize <= 0 || batchSize > 1000) {
        throw new IllegalArgumentException("batchSize must be between 1 and 1000");
      }
      if (maxQueueSize <= 0) {
        throw new IllegalArgumentException("maxQueueSize must be > 0");
      }
      if (maxQueueBytes <= 0) {
        throw new IllegalArgumentException("maxQueueBytes must be > 0");
      }
      if (maxBatchBytes < MIN_BATCH_BYTES) {
        throw new IllegalArgumentException("maxBatchBytes must be >= " + MIN_BATCH_BYTES);
      }
      if (maxRetries < UNLIMITED_RETRIES) {
        throw new IllegalArgumentException("maxRetries must be >= 0, or -1 for no attempt cap");
      }
      if (maxRetryDuration.isNegative()) {
        throw new IllegalArgumentException("maxRetryDuration must be >= 0");
      }
      if (shutdownTimeout.isNegative()) {
        throw new IllegalArgumentException("shutdownTimeout must be >= 0");
      }
      if (flushInterval.isNegative() || flushInterval.isZero()) {
        throw new IllegalArgumentException("flushInterval must be > 0");
      }
      if (timeout.isNegative() || timeout.isZero()) {
        throw new IllegalArgumentException("timeout must be > 0");
      }
      if (retryBackoffBase.isNegative() || retryBackoffBase.isZero()) {
        throw new IllegalArgumentException("retryBackoffBase must be > 0");
      }
      if (retryBackoffMax.isNegative() || retryBackoffMax.isZero()) {
        throw new IllegalArgumentException("retryBackoffMax must be > 0");
      }
      if (heartbeatInterval.compareTo(MIN_HEARTBEAT_INTERVAL) < 0) {
        throw new IllegalArgumentException(
            "heartbeatInterval must be >= " + MIN_HEARTBEAT_INTERVAL.toSeconds() + " seconds");
      }
      if (!Strings.isBlank(environment)) {
        environment = environment.trim().toLowerCase(Locale.ROOT);
      }
      return new ApiLensConfig(this);
    }
  }
}
