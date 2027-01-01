# Changelog

## Unreleased

- Idempotent ingest: every request, span and log batch is sent with an
  `Idempotency-Key` header, a random key made when the batch is created and
  reused on every retry of that batch, so a batch whose response was lost (a
  timeout after ingest stored it) is not stored twice. Ingest's `409`
  `{"error":"idempotency_conflict"}` (the first attempt is still being
  processed) is retried like a `503`, honouring `Retry-After`; any other
  `409` is still dropped as `non_retryable`.
- Application logs (ADR 0025). `apilens.capture-logs` (env
  `APILENS_CAPTURE_LOGS`) now takes a level, the same as the Python and JS
  SDKs: `errors` (the default), `warning`, `info` or `debug`; `off` still
  attaches no appender. The Logback and Log4j2 appenders now ship every
  event at that level, not only `ERROR` events with a throwable: a plain
  `ERROR` is now sent too under the default. Each log carries:
  - `request_span_id`, the span id of the request it was written in, so the
    dashboard shows that request (and its payload) next to the log;
  - `message_template` and `message.parameter.<n>` for a message logged
    with arguments, SLF4J key-value pairs and Log4j2 `MapMessage` entries as
    attributes (numbers stay numbers);
  - the code location (file, line, `Class.method`) and `origin`
    (`auto.log.logback`, `auto.log.log4j2`, `auto.http`).
  An exception logged at `WARN` keeps its level. New: `CaptureLogs`,
  `attach(client, CaptureLogs)` and the `(client, CaptureLogs)` appender
  constructors, `LogRecord.Builder` `attribute(String, Object)`,
  `messageTemplate`, `origin`, `requestSpanId` and `code`.

- Removed: LLM / AI-call capture. `ApiLens` (`job`, `setConversation`,
  `setAgent`), the `ai.apilens.llm` package (`ApiLensLlm`, `ApiLensExecutors`,
  `ApiLensGenAiSpanProcessor`), `ApiLensAnthropicInterceptor`,
  `ApiLensBedrockInterceptor` (and its AWS SDK registration) and
  `ApiLensLlmAutoConfiguration` are gone, as are the `captureLlmCalls`,
  `captureLlmContent`, `llmHosts` and `llmCallsPath` options (Spring
  `apilens.capture-llm-calls`, `apilens.capture-llm-content`,
  `apilens.llm-hosts`, `apilens.llm-calls-path`,
  `apilens.propagate-thread-context`; env `APILENS_CAPTURE_LLM_CALLS`,
  `APILENS_CAPTURE_LLM_CONTENT`), the `llm_content_overflow` drop reason and the
  `POST /v1/llm-calls` upload. Calls to LLM providers are now ordinary outbound
  HTTP spans and dependencies. `ApiLensOkHttpInterceptor` stays as a
  spans-only interceptor (`new ApiLensOkHttpInterceptor(tracing)`); Spring Boot
  no longer adds it to `OkHttpClient` beans. The optional Anthropic, AWS SDK and
  OpenTelemetry SDK dependencies are dropped.
- Trace-consistent sampling and span weights (ADR 0018). The rate decision is
  no longer a random draw: it is a function of the trace id
  (`Sampler.traceSampled(traceId, rate)`: the last 13 hex digits of the trace
  id, as a number, below `rate * 2^52`), so every service on a trace keeps or
  drops it together. `SampleDecision.probability(p)` is decided the same way.
  Outbound calls send `tracestate: apilens=r:<rate>` with the trace's rate
  next to `traceparent`, and an incoming one replaces `sampleRate` for that
  request; new option `continueTraceSampling` (default `true`,
  `apilens.continue-trace-sampling`, `APILENS_CONTINUE_TRACE_SAMPLING`) turns
  that off. The remote `sample_rate` now caps the rate of that one decision
  instead of being a second draw. The outgoing `traceparent` flag is `01` only
  when the request's detail was kept at request start, `00` otherwise. Spans
  carry `sample_rate`, the probability that their request's detail was stored
  (left out when 1: failed requests and slow requests kept for being slow; a
  sampling callback's `KEEP` carries 1 or the remote cap, its probability `p`
  carries `min(p, remote cap)`). The remote capture policy gains
  `keep_slow_traces` and `slow_trace_ms` (1000 to 600000); they can turn slow
  keeping off and raise the 1 s floor, never the reverse. The `Sampler`
  constructor that took a random source and `RemotePolicy.keeps` are
  deprecated and no longer used.
- Dependency summary and slow traces (ADR 0012): every request record carries
  `deps`, the JDBC statements and outbound HTTP calls the request made,
  counted per dependency (kind, system, database or host, operation) with
  calls, total and slowest time, and errors. It is never sampled, so time per
  dependency is exact at any `sampleRate`; at most 50 groups per request, the
  rest folded into one `other` group per kind. Statement text, URLs and
  parameters are not part of it. Spans now carry the request they ran in
  (`attribution: "request"`, `root_method`, `root_path`, `consumer_id`,
  `consumer_group`). A request slower than twice its endpoint's recent p95,
  and slower than 1 s, keeps its spans even when sampling dropped its detail
  (its headers and bodies stay dropped). New options `captureDependencies`
  (`apilens.capture-dependencies`, env `APILENS_CAPTURE_DEPENDENCIES`, default
  on) and `keepSlowTraces` (`apilens.keep-slow-traces`, env
  `APILENS_KEEP_SLOW_TRACES`, default on).
- AI call content (P8.2, opt-in): `apilens.capture-llm-content` /
  `captureLlmContent(true)` / env `APILENS_CAPTURE_LLM_CONTENT` adds a
  `content` member (prompt messages and reply, normalised across OpenAI chat and
  Responses, Anthropic, Gemini, Bedrock Converse, Cohere v2 and Ollama chat) to
  each chat-like call record. Base64 media become size and hash markers, emails
  and API keys are redacted, JSON tool arguments get the body-field rules, text
  is capped at 64 KB per string and 256 KB per call. Content follows the
  request's sample decision (the call itself is always sent), is never logged,
  and a failure reading it only drops `content`. JSON text is redacted value by
  value; the per-call budget goes to the reply, the system prompt, then the
  newest messages first; a request sampled out at its start builds no content;
  at most 1 MiB of content is held per request (`llm_content_overflow` counts
  the rest). `LlmContext.beginRequest(trace, sampledIn)` carries the
  request-time decision.
- AI calls (ADR 0011): calls to LLM providers (OpenAI, Azure OpenAI,
  Anthropic, Gemini, Vertex AI, Bedrock, OpenAI-compatible APIs, Cohere,
  Ollama, gateways) are recorded on `POST /v1/llm-calls` with model, tokens in
  non-overlapping buckets, latency, time to first token, finish reason, tool
  names and the endpoint and consumer of the request that made them. Never
  sampled; prompts and completions are never read. Captured on the
  RestClient/RestTemplate interceptor, the WebClient filter, the wrapped
  `java.net.http.HttpClient`, a new OkHttp interceptor
  (`ApiLensOkHttpInterceptor`, also for the OpenAI Java SDK), an interceptor for
  the Anthropic Java SDK (`ApiLensAnthropicInterceptor`) and an AWS SDK
  execution interceptor for Bedrock (registered automatically). Streams (SSE,
  NDJSON, AWS event stream) are observed without changing the bytes the app
  reads. Calls in a request are held until the request is captured, so a
  consumer set after the call still counts; at most 500 per request, the rest
  folded into overflow rows. `ApiLens.job(...)`, `ApiLens.setConversation`,
  `ApiLens.setAgent`; `ApiLensExecutors.wrap(...)` and a task decorator composed into Spring's executors
  carry the attribution to worker threads. `apilens.capture-llm-calls`,
  `apilens.llm-hosts`, `apilens.propagate-thread-context`, env
  `APILENS_CAPTURE_LLM_CALLS`. Ingest answering 404 pauses AI calls for 10 minutes, then probes again.
- Delivery without silent loss: a batch that fails with 408/429/5xx or a
  network error is retried with backoff for up to `maxRetryDuration`
  (default 300 s, `APILENS_MAX_RETRY_SECONDS`, `apilens.max-retry-duration`)
  instead of 3 attempts; `maxRetries` now defaults to `-1` (no attempt cap).
  A 200 partial accept drops only the refused records (`invalid`,
  `app_rejected`). Every drop is counted per signal and reason, logged at
  `WARNING` (at most once a minute) and reported in the next heartbeat's
  `dropped` field, reset once a heartbeat is accepted.
- JVM shutdown hook: a client not managed by Spring flushes its queues when
  the JVM exits. The flush of `shutdown()` and the hook is bounded by
  `shutdownTimeout` (default 5 s); records still unsent then are counted as
  `shutdown`. `registerShutdownHook(false)` turns the hook off; the Spring
  Boot auto-configuration does, since Spring closes the client itself.
- Logged exceptions: Spring Boot attaches a Logback appender (and a Log4j2
  appender when Log4j2 is the logging system) that ships every event logged at
  `ERROR` with a throwable as an `apilens.exception` log with the full
  exception payload, tied to the current request's trace. Handled exceptions
  that are only logged are now captured. `apilens.capture-logs=off` turns it
  off; outside Spring Boot use `ApiLensLogbackAppender.attach(client)` or
  `ApiLensLog4j2Appender.attach(client)`.
- Full exception payload: the `apilens.exception` log now reports the
  qualified class name (`java.lang.IllegalStateException: ...`), unwraps the
  `ServletException` Spring MVC wraps handler exceptions in, and carries the
  full `printStackTrace` output (every `Caused by` and `Suppressed`). Log
  payloads are capped at 64 KiB keeping the head and the tail with a
  `\n…[N chars truncated]…\n` marker, so the root cause survives. The log
  carries `exception.type`, `exception.message` and `exception.chain_depth`
  attributes.
- README restructured to match the Python SDK's: the `ApiLensConfig` and
  filter option tables list the same options in the same order (options the
  Java SDK does not offer are marked), plus the full environment-variable and
  `apilens.*` property tables. `ReadmeTest` fails when a builder option,
  Spring property or `APILENS_*` variable is missing from the README.
- Added Spring WebFlux support: `ApiLensWebFilter` (a `WebFilter`) with the
  servlet filter's options, body capture by `DataBuffer` decoration within
  `maxPayloadBytes`, route templates from
  `HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE`, consumers via
  `ApiLensWebFilter.setConsumer(exchange, ...)` or an
  `ApiLensWebFluxConsumerResolver` bean, and `ApiLensWebFluxAutoConfiguration`
  for reactive apps (the servlet filter backs off). The metadata report lists
  WebFlux `@RequestMapping` routes too.
- Added `captureProfile` presets (`CaptureProfile.METADATA` / `REDACTED` /
  `FULL`, `apilens.capture-profile`, `APILENS_CAPTURE_PROFILE`) with the Python
  and TypeScript semantics: a preset only fills capture flags left unset.
- Added `ApiLensConfig.fromEnv()` / `builderFromEnv()` and
  `ApiLensSpringOptions.fromEnv()` / `builderFromEnv()` reading `APILENS_*`
  (parser: `ApiLensEnv`); precedence explicit > env > profile > default.
  `APILENS_EXCLUDE_USER_AGENTS` is now added to the configured patterns, like
  `APILENS_EXCLUDE_PATHS`.
- Added the `apilens.capture-profile`, `apilens.max-queue-bytes`,
  `apilens.max-batch-bytes` and `apilens.compress` Spring properties; every
  `apilens.*` property now has a description in the generated
  `spring-configuration-metadata.json` (the configuration processor is wired
  explicitly in the compiler plugin).
- `ApiLensProperties` capture flags (`capture-headers`, `capture-payloads`,
  `log-request-body`, `log-response-body`, `max-payload-bytes`) are nullable so
  a profile can fill them; their accessors are now `getX()` returning
  `Boolean` / `Integer`.
- Added the heartbeat: `POST /v1/heartbeat` on start, every
  `heartbeatInterval` (`apilens.heartbeat-interval`, default 60 s, minimum
  10 s) and a final one on shutdown, carrying SDK/runtime versions, pid,
  uptime and `stats()`. Its response's capture policy is exposed as
  `client.remotePolicy()` (`RemotePolicy`) and applied by the Spring filter;
  it can only narrow capture (disable, lower sample rate, drop headers or
  bodies, lower the body cap). `apilens.send-heartbeat` /
  `APILENS_SEND_HEARTBEAT=false` turn it off.
- Added the app metadata report: `POST /v1/metadata` once per process when the
  Spring application is ready, with Spring Boot/Spring/Java versions, the
  Spring MVC route templates and the effective capture config.
  `apilens.send-metadata` / `APILENS_SEND_METADATA=false` turn it off.
  `spring-webmvc` is now an optional dependency.
- Built-in default masking patterns for query params, headers and JSON/form
  body fields (`Redactor.DEFAULT_MASK_*`, same lists as the Python SDK) are now
  always applied; user `redact-*` patterns extend them. Matching body fields
  with boolean or `null` values stay visible, nested objects/arrays are masked
  whole, and bodies with nothing to mask are sent unchanged.
- Added `apilens.capture-ip` / `apilens.anonymize-ip` (`captureIp` /
  `anonymizeIp` on `ApiLensSpringOptions`) and `IpPrivacy`: IPv4 truncated to
  /24, IPv6 to /48. `APILENS_CAPTURE_IP=false` / `APILENS_ANONYMIZE_IP=true`
  can only tighten the configured policy.
- Added sampling: `sampleRate` (`apilens.sample-rate`) plus `sampleOnRequest` /
  `sampleOnResponse` callbacks returning `SampleDecision` (`KEEP`, `DROP`,
  `probability(p)`, `UNDECIDED`). A sampled-out request still sends its base
  record with `sampled: false` but no headers, bodies, span or error log, so
  metrics are unchanged. Callback exceptions count as `UNDECIDED`.
  `RequestRecord` gained `sampled` (wire field `sampled`, default `true`).
- Added `maskRequestBody` / `maskResponseBody` callbacks
  (`BiFunction<RequestInfo|ResponseInfo, byte[], byte[]>`) that run on the
  captured raw body before the regex masking; `null` or an exception stores
  `[masked]`. Spring Boot apps set them with an `ApiLensSpringOptionsCustomizer`
  bean.
- Body capture is content-type aware: only JSON, `text/*` and form-encoded
  bodies are captured (form fields masked via the query redactor); other types
  are stored as `[<content-type>, N bytes omitted]`.

- Added request exclusions: `apilens.exclude-paths`, `apilens.exclude-user-agents`
  and built-in default exclusions for health checks, probes and static
  well-known files (`apilens.default-exclusions`, on by default). Excluded
  requests bypass the Spring filter entirely.
- Added delivery safety: a byte-bounded queue (`maxQueueBytes`), `maxBatchBytes`
  batch cutting with oversized-record truncation, gzip request bodies
  (`compress`), 408/429/5xx retry with full-jitter backoff and `Retry-After`,
  per-reason drop counts, `ClientStats stats()`, and an optional Micrometer
  binder (`ApiLensMetrics`) auto-registered by Spring Boot.

## 0.1.0

- Added the first API Lens Java SDK release.
- Added a bounded background batching client for requests, spans, and logs.
- Added Spring Boot auto-configuration and Spring MVC servlet filtering.
- Added route-template grouping, payload/header capture, redaction, consumer
  attribution, trace context, and automatic 5xx/exception log capture.
