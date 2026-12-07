import type { SampleOnRequest, SampleOnResponse } from "./sampling.js";
import type { RequestBodyMasker, ResponseBodyMasker } from "./sanitize.js";

export type Logger = {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export type ApiLensRecordInput = {
  timestamp?: Date | string | number;
  environment?: string;
  project_slug?: string;
  app_id?: string;
  method: string;
  /** Endpoint grouping path (route template, e.g. `/orders/{id}`). */
  path: string;
  /** Exact path as received, with the (redacted) query string. Defaults to `path`. */
  raw_path?: string;
  status_code: number;
  response_time_ms: number;
  request_size?: number;
  response_size?: number;
  ip_address?: string;
  user_agent?: string;
  consumer_id?: string;
  consumer_name?: string;
  consumer_group?: string;
  request_payload?: string;
  response_payload?: string;
  request_headers?: string;
  response_headers?: string;
  release?: string;
  commit?: string;
  /** W3C trace id (32 hex) of the request; empty when tracing is off. */
  trace_id?: string;
  /** This service's span id (16 hex) for the request. */
  span_id?: string;
  /**
   * False when the request was sampled out: the base record is still sent
   * (it counts in metrics) but headers and payloads are dropped. Default true.
   */
  sampled?: boolean;
  /** The request's dependency summary (see `captureDependencies`). */
  deps?: ApiLensDependency[];
};

/**
 * One dependency of a request, as sent in the request record's `deps`: the
 * calls it made to one `(kind, system, target, operation)` and their time.
 */
export type ApiLensDependency = {
  /** `db` or `http`. */
  kind: string;
  /** `postgresql`, `mysql`, `prisma`, ...; `http` for outbound HTTP; `other` for folded groups. */
  system: string;
  /** Database name or HTTP host ("" when unknown). */
  target: string;
  /** `SELECT`, `INSERT`, ... or the HTTP method. */
  operation: string;
  calls: number;
  total_ms: number;
  max_ms: number;
  errors: number;
};

export type ApiLensRecord = {
  timestamp: string;
  environment: string;
  project_slug: string;
  app_id: string;
  method: string;
  path: string;
  raw_path: string;
  status_code: number;
  response_time_ms: number;
  request_size: number;
  response_size: number;
  ip_address: string;
  user_agent: string;
  consumer_id: string;
  consumer_name: string;
  consumer_group: string;
  request_payload: string;
  response_payload: string;
  request_headers: string;
  response_headers: string;
  release: string;
  commit: string;
  trace_id: string;
  span_id: string;
  sampled: boolean;
  /** The SDK process that served the request (its heartbeat `instance_id`). */
  instance_id?: string;
  /** Dependency summary; left out when the request made no calls. */
  deps?: ApiLensDependency[];
};

/** One span, as sent to `POST /v1/traces` (`{"spans": [...]}`). */
export type ApiLensSpanRecord = {
  /** Start of the span (ISO 8601). */
  timestamp: string;
  environment: string;
  project_slug: string;
  app_id: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string;
  name: string;
  /** `server` for the request span, `http` for outbound calls. */
  kind: string;
  service_name: string;
  duration_ms: number;
  status: "ok" | "error";
  status_code: number;
  attributes: Record<string, string>;
  release: string;
  commit: string;
  /**
   * `request` on a span emitted inside a request, with that request's
   * endpoint and consumer below. All five are left out otherwise.
   */
  attribution?: "request";
  root_method?: string;
  /** The request's route template (`/orders/{id}`). */
  root_path?: string;
  consumer_id?: string;
  consumer_group?: string;
  /**
   * The probability, in (0, 1], that this request's detail was stored (ADR
   * 0018). Left out when it is 1: a failed request, a slow one kept as a
   * slow trace, one a sampling callback kept, or no sampling at all.
   */
  sample_rate?: number;
};

/** One log, as sent to `POST /v1/logs` (`{"logs": [...]}`). */
export type ApiLensLogRecord = {
  timestamp: string;
  environment: string;
  project_slug: string;
  app_id: string;
  level: string;
  message: string;
  logger_name: string;
  endpoint_method: string;
  endpoint_path: string;
  status_code: number;
  consumer_id: string;
  consumer_name: string;
  consumer_group: string;
  trace_id: string;
  span_id: string;
  /**
   * The full exception (stack, causes, AggregateError members; 64 KiB
   * head+tail cap), when the request failed with an error.
   */
  payload: string;
  /** `exception.type`, `exception.message`, `exception.chain_depth` on an exception log. */
  attributes?: Record<string, string>;
  release: string;
  commit: string;
};

/**
 * Token buckets of one LLM call. They never overlap: `input` excludes cache
 * reads and writes, `output` excludes reasoning (ADR 0011).
 */
export type ApiLensLlmUsage = {
  input: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  output: number;
  reasoning: number;
  audio_in: number;
  audio_out: number;
  image_in: number;
};

/**
 * One call the app made to an LLM provider, as sent to `POST /v1/llm-calls`
 * (`{"llm_calls": [...]}`). Never sampled: every call is sent so tokens and
 * cost per endpoint stay exact. Prompts and completions are read only with
 * `captureLlmContent` (`content`).
 */
export type ApiLensLlmCallRecord = {
  /** Start of the call (ISO 8601). */
  timestamp: string;
  environment: string;
  project_slug: string;
  app_id: string;
  trace_id: string;
  /** The outbound HTTP span of the call, when one was recorded. */
  span_id: string;
  /** The provider's id of the response (`chatcmpl-…`, `msg_…`), the dedupe key. */
  response_id: string;
  /** `request`, `job`, `propagated` or `none`. */
  attribution: string;
  method: string;
  /** The endpoint (route template) of the request that made the call. */
  path: string;
  consumer_id: string;
  consumer_name: string;
  consumer_group: string;
  job_name: string;
  provider: string;
  request_model: string;
  response_model: string;
  operation: string;
  service_tier: string;
  usage: ApiLensLlmUsage;
  /** Non-token billing (images, web searches), with its `unit_kind`. */
  units: number;
  unit_kind: string;
  /** The cost a gateway reported (OpenRouter, LiteLLM proxy), USD. */
  provider_cost_usd: number | null;
  status: "ok" | "error";
  error_type: string;
  finish_reason: string;
  attempt: number;
  streaming: boolean;
  /** Tokens counted from the text because the stream reported none. */
  usage_estimated: boolean;
  /** Finished after the response was sent: in the request's cost, not its latency. */
  after_response: boolean;
  duration_ms: number;
  ttft_ms: number | null;
  agent_name: string;
  conversation_id: string;
  tool_calls: string[];
  /** `http` for calls read on `fetch` / `http`. */
  capture_layer: string;
  sdk: string;
  release: string;
  commit: string;
  /**
   * The prompt messages and the reply (P8.2), only with `captureLlmContent`
   * on, for a chat-like call of a request sampled in. Media are markers,
   * secrets redacted, strings capped.
   */
  content?: ApiLensLlmContent;
};

/** One tool call of a message in `ApiLensLlmContent`. */
export type ApiLensLlmToolCall = {
  /** Left out when the provider gave none (Gemini). */
  id?: string;
  name: string;
  /** The arguments as compact JSON (redacted, capped). */
  arguments: string;
};

/** One message of an LLM call's content, normalised across providers. */
export type ApiLensLlmMessage = {
  role: "system" | "user" | "assistant" | "tool";
  /** Text parts joined with a newline; media as `[image 3 KB sha256:…]` markers. */
  text: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ApiLensLlmToolCall[];
  /** Set when a cap cut this message's text or arguments. */
  truncated?: boolean;
};

/** The `content` member of an LLM call record (`captureLlmContent`). */
export type ApiLensLlmContent = {
  /** The input as sent, in order; system / instructions first. */
  messages: ApiLensLlmMessage[];
  /** The model's answer; null when the call failed or had none. */
  reply: ApiLensLlmMessage | null;
  /** True when any cap cut anything. */
  truncated: boolean;
};

/** Options for `captureException`. */
export type CaptureExceptionOptions = {
  /** ERROR (default) or WARN, for an error the app caught and handled. */
  level?: "ERROR" | "WARN";
  /**
   * How the error was caught, sent as the `exception.mechanism` attribute
   * (default `captureException`; the process listeners use
   * `uncaughtException` / `unhandledRejection`).
   */
  mechanism?: string;
};

/** How the client delivers: from timers, or once per request (see `flushMode`). */
export type ApiLensFlushMode = "background" | "inline";

export type ApiLensClientConfig = {
  apiKey?: string;
  api_key?: string;
  projectSlug?: string;
  project_slug?: string;
  /**
   * App name (free-form, e.g. "Orders API"; the server slugifies it). Optional:
   * falls back to env `APILENS_APP_ID`, then `OTEL_SERVICE_NAME`; with none set,
   * data goes to the project's default app.
   */
  appId?: string;
  app_id?: string;
  baseUrl?: string;
  base_url?: string;
  ingestPath?: string;
  ingest_path?: string;
  /** Path of the spans endpoint, relative to `baseUrl` (default `traces`). */
  tracesPath?: string;
  /** Path of the logs endpoint, relative to `baseUrl` (default `logs`). */
  logsPath?: string;
  environment?: string;
  /**
   * Deploy correlation, stamped on every record. When omitted they are read
   * from the environment: APILENS_RELEASE; APILENS_COMMIT / GIT_COMMIT /
   * SOURCE_VERSION / RENDER_GIT_COMMIT / VERCEL_GIT_COMMIT_SHA / HEROKU_SLUG_COMMIT.
   */
  release?: string;
  commit?: string;
  batchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  maxQueueSize?: number;
  /**
   * Memory cap for the queue, in estimated bytes (default 64 MB). When full,
   * the oldest records are dropped (counted as `queue_bytes`).
   */
  maxQueueBytes?: number;
  /**
   * Upper bound for one ingest request body before compression (default
   * 4 MB). Batches are cut at `batchSize` or this, whichever comes first; a
   * single larger record is truncated, payloads first (counted as `truncated`).
   */
  maxBatchBytes?: number;
  /** Gzip request bodies to ingest (default true). */
  compress?: boolean;
  /**
   * `"background"` (default): batches, heartbeats and the metadata report are
   * sent from timers. `"inline"`: no timers at all; the adapter (Hono on an
   * edge runtime) calls `client.flushInline()` at the end of each request,
   * which sends what is queued plus a due heartbeat and the metadata report.
   */
  flushMode?: ApiLensFlushMode;
  /**
   * Optional cap on retries of one batch. Default: no cap; a batch is retried
   * until `maxRetrySeconds` has passed.
   */
  maxRetries?: number;
  /**
   * How long one batch keeps being retried (408/429/5xx/network errors) with
   * backoff before it is dropped as `retries_exhausted` (default 300 s).
   */
  maxRetrySeconds?: number;
  /**
   * Flush what is queued when the process exits (`beforeExit`, `SIGTERM`,
   * `SIGINT`; Node, background flush mode). Default true. The signal is not
   * swallowed: when no other listener handles it, it is raised again after
   * the flush, so the process still exits.
   */
  flushOnShutdown?: boolean;
  /** Upper bound on the flush at shutdown or exit, in ms (default 5000). */
  shutdownTimeoutMs?: number;
  /**
   * Capture `uncaughtException` and `unhandledRejection` (Node, background
   * flush mode) as ERROR exception logs and flush them before the process
   * exits. Default true. Node's exit behaviour is kept: an error that would
   * have crashed the process still crashes it (exit code 1) after the flush,
   * bounded by `shutdownTimeoutMs`; an app listener stays in charge.
   */
  captureUnhandled?: boolean;
  /** Full-jitter exponential backoff for 408/429/5xx/network errors. */
  retryBackoffBaseMs?: number;
  retryBackoffMaxMs?: number;
  enabled?: boolean;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  /** Called with a `stats()` snapshot after every flush (e.g. to export metrics). */
  onStats?: (stats: ApiLensClientStats) => void;
  /**
   * Send `POST /v1/heartbeat` on start, every `heartbeatIntervalMs` and once
   * more on shutdown (default true). Its response carries the app's remote
   * capture policy, which can only narrow what is captured.
   * `APILENS_SEND_HEARTBEAT=false` also turns it off.
   */
  sendHeartbeat?: boolean;
  /** Milliseconds between heartbeats (default 60 000, at least 10 000). */
  heartbeatIntervalMs?: number;
  /** Path of the heartbeat endpoint, relative to `baseUrl` (default `heartbeat`). */
  heartbeatPath?: string;
  /**
   * Send `POST /v1/metadata` (framework, Node version, routes, effective
   * config) once per process start (default true).
   * `APILENS_SEND_METADATA=false` also turns it off.
   */
  sendMetadata?: boolean;
  /** Path of the metadata endpoint, relative to `baseUrl` (default `metadata`). */
  metadataPath?: string;
  /**
   * Sample CPU, memory, the container's cgroup and runtime health (event
   * loop, heap, GC, DB pools) and send them in every heartbeat (default
   * true). `APILENS_CAPTURE_RESOURCES=false` also turns it off. The remote
   * policy can only narrow it.
   */
  captureResources?: boolean;
  /** Milliseconds between resource samples (default and minimum 15 000). */
  resourcesIntervalMs?: number;
  /**
   * Include the top 20 processes of the same container (pid, ppid, name,
   * CPU, RSS; never command lines or environments) in the heartbeat; Linux
   * only, off by itself on a host PID namespace (default true).
   */
  captureProcessList?: boolean;
  /**
   * Capture the calls the app makes to LLM providers (OpenAI, Azure OpenAI,
   * Anthropic, Gemini, Vertex, Bedrock, Mistral, Groq, OpenRouter, Ollama,
   * ...) with their tokens, model, latency and the endpoint and consumer that
   * made them (default true). Read on `fetch` and `http`/`https`; never
   * sampled; prompts and completions are read only with `captureLlmContent`.
   * `APILENS_CAPTURE_LLM_CALLS=false` also turns it off.
   */
  captureLlmCalls?: boolean;
  /**
   * Extra hosts to read as LLM calls, e.g. `{ "llm-gateway.internal:4000":
   * "litellm" }` (a gateway, a self-hosted model server). The path picks the
   * API shape (`/chat/completions`, `/messages`, ...). Process-wide: the
   * hosts of every client add up.
   */
  llmHosts?: Record<string, string>;
  /**
   * Add `stream_options.include_usage` to OpenAI-compatible streamed chat
   * requests sent with `fetch` that do not ask for it, so their usage is
   * exact rather than estimated (default false: the extra final chunk has no
   * `choices`, which breaks code that indexes `chunk.choices[0]`). Per
   * client: a request uses the setting of the middleware that captured it.
   * `APILENS_INJECT_STREAM_USAGE`.
   */
  injectStreamUsage?: boolean;
  /**
   * Also send the prompt messages and the reply of chat-like LLM calls
   * (default false). Only for a request sampled in (a call outside a request
   * always, while on); base64 media become `[image 3 KB sha256:…]` markers,
   * emails and API keys `[redacted]`, JSON tool arguments and results get
   * the `redactBodyFields` rules, and each string is capped at 64 KB (256 KB
   * per call). Per client. `APILENS_CAPTURE_LLM_CONTENT`.
   */
  captureLlmContent?: boolean;
  /** Path of the LLM calls endpoint, relative to `baseUrl` (default `llm-calls`). */
  llmCallsPath?: string;
};

export type ApiLensDropReason =
  | "queue_full"
  | "queue_bytes"
  | "non_retryable"
  | "retries_exhausted"
  | "shutdown"
  | "span_cap"
  | "server_rejected"
  | "truncated"
  | "llm_content_overflow";

/** The signals the client queues and reports drops for. */
export type ApiLensSignal = "requests" | "spans" | "logs" | "llm_calls";

export type ApiLensClientStats = {
  queuedRecords: number;
  queuedBytes: number;
  sentBatches: number;
  sentRecords: number;
  failedBatches: number;
  /** Estimated bytes held by the span and log queues. */
  queuedSpanBytes: number;
  queuedLogBytes: number;
  /** Records lost for any reason (sum of dropCounts minus `truncated`). */
  droppedCount: number;
  dropCounts: Record<ApiLensDropReason, number>;
  lastError: string | null;
  /** ISO 8601 time of the last accepted batch. */
  lastSuccessAt: string | null;
};

export type ApiLensConsumer = {
  id?: string;
  identifier?: string;
  name?: string;
  group?: string;
  consumer_id?: string;
  consumer_name?: string;
  consumer_group?: string;
};

/**
 * Capture posture preset (see `CAPTURE_PROFILES` in `env.ts`):
 * - `metadata`: no headers and no bodies, only the base record;
 * - `redacted`: headers and bodies on, bodies capped at 16 KB, built-in masking;
 * - `full`: the current defaults (same as leaving it unset).
 * Individual flags (in code or `APILENS_*`) always win over the preset.
 */
export type CaptureProfile = "metadata" | "redacted" | "full";

export type RequestLoggingConfig = {
  logRequestBody?: boolean;
  logResponseBody?: boolean;
  capturePayloads?: boolean;
  maxPayloadBytes?: number;
  /**
   * Capture request/response headers as JSON (default true). Values of
   * built-in sensitive headers are always sent as `[redacted]`; the blob is
   * capped at 8 KB.
   */
  captureHeaders?: boolean;
};

export type ApiLensExpressConfig = ApiLensClientConfig & {
  client?: unknown;
  env?: string;
  clientId?: string;
  client_id?: string;
  requestLogging?: RequestLoggingConfig;
  /**
   * Capture posture preset; fills only the `requestLogging` flags you did not
   * set. Also `APILENS_CAPTURE_PROFILE`. Default: unset (= `full`).
   */
  captureProfile?: CaptureProfile;
  /**
   * Regexes (case-insensitive, searched against the request path without the
   * query string) whose matching requests bypass capture entirely. A string is
   * split on commas. `APILENS_EXCLUDE_PATHS` adds patterns on top.
   */
  excludePaths?: string | ReadonlyArray<string | RegExp>;
  /** Regexes (case-insensitive) on the User-Agent header; matches bypass capture. */
  excludeUserAgents?: string | ReadonlyArray<string | RegExp>;
  /**
   * Apply the built-in health-check / probe exclusions (default true). See
   * `DEFAULT_EXCLUDED_PATHS` and `DEFAULT_EXCLUDED_USER_AGENTS`.
   */
  defaultExclusions?: boolean;
  /*
   * PII redaction. Each list holds regexes (strings or `RegExp`, matched
   * case-insensitively anywhere in the NAME; anchor for exact matches) that
   * EXTEND the built-in `DEFAULT_MASK_*` patterns, which always apply. Matching
   * values become `[redacted]` before the record is queued. An invalid regex
   * throws when the middleware is created.
   */
  /** Query-parameter names to redact (on top of `DEFAULT_MASK_QUERY_PARAMS`). */
  redactQueryParams?: ReadonlyArray<string | RegExp>;
  /** Header names to redact (on top of `SENSITIVE_HEADERS` / `DEFAULT_MASK_HEADER_PATTERNS`). */
  redactHeaders?: ReadonlyArray<string | RegExp>;
  /** JSON body field names to redact, at any depth (on top of `DEFAULT_MASK_BODY_FIELDS`). */
  redactBodyFields?: ReadonlyArray<string | RegExp>;
  /**
   * `(info, body: Buffer) => Buffer | null`, run on the captured (truncated)
   * request body BEFORE the regex field masking, which still applies to what
   * it returns. Return `null` to store the whole body as `[masked]`; a throw
   * or a non-Buffer return also stores `[masked]` (fail closed).
   */
  maskRequestBody?: RequestBodyMasker;
  /** Same as `maskRequestBody`, for the response body. */
  maskResponseBody?: ResponseBodyMasker;
  /**
   * Media-type globs whose bodies are captured (default
   * `DEFAULT_CAPTURE_CONTENT_TYPES`: JSON, `text/*`, form-encoded). Any other
   * body (multipart, binary, no Content-Type) is never buffered and is stored
   * as `[<content-type>, N bytes omitted]`. A string is split on commas.
   */
  captureContentTypes?: string | ReadonlyArray<string>;
  /*
   * Sampling. A sampled-out request still sends its base record with
   * `sampled: false` (so traffic, error and latency metrics are unchanged);
   * only headers and bodies are dropped. See `sampling.ts`.
   */
  /** Probability in [0, 1] that a request keeps its detail (default 1). Throws if out of range. */
  sampleRate?: number;
  /**
   * Runs when the request arrives. `true`/`false` is final, a number is a
   * probability, `undefined`/`null` falls back to `sampleRate`. Throwing
   * counts as `undefined`.
   */
  sampleOnRequest?: SampleOnRequest;
  /**
   * Runs after the response (status, latency, consumer). Same return values;
   * `undefined` keeps the prior decision. Cannot resurrect a request sampled
   * out at request time.
   */
  sampleOnResponse?: SampleOnResponse;
  /**
   * Parametrize id-looking segments (`/orders/42` → `/orders/{id}`) when no
   * Express route matched (default true). `APILENS_PARAMETRIZE_PATHS=false`
   * turns it off regardless. Matched route templates are always used.
   */
  parametrizePaths?: boolean;
  /**
   * Tracing (default true): a W3C trace id per request (continuing an
   * incoming `traceparent`), a `server` span per request, child `http` spans
   * for outbound `http`/`https`/`fetch` calls with `traceparent` propagated,
   * and an ERROR log with the stack on an unhandled error or 5xx. False
   * turns all of it off. `APILENS_CAPTURE_SPANS=false` turns it off
   * regardless of this option.
   */
  captureSpans?: boolean;
  /**
   * Database spans (default true, needs `captureSpans`): a child `db` span
   * per `pg` / `mysql2` statement with the statement's literals replaced by
   * `?`. Prisma: use the client returned by `instrumentPrisma(prisma)`.
   */
  captureDbSpans?: boolean;
  /**
   * Dependency summary (default true, needs `captureSpans`): every database
   * statement and outbound HTTP call a request makes is counted per
   * dependency (system, database or host, operation) and sent on the request
   * record as `deps`. Never sampled, so time per dependency is exact at any
   * `sampleRate`. `APILENS_CAPTURE_DEPENDENCIES`.
   */
  captureDependencies?: boolean;
  /**
   * Default true: a request slower than twice its endpoint's recent p95, and
   * slower than 1 s, keeps its spans even when `sampleRate` dropped its
   * detail. Its headers and bodies stay dropped. `APILENS_KEEP_SLOW_TRACES`.
   */
  keepSlowTraces?: boolean;
  /**
   * Default true: when the caller sends `tracestate: apilens=r:<rate>` (an
   * API Lens SDK upstream does), that rate decides this request's detail in
   * place of `sampleRate`, so a trace is kept or dropped as a whole. False
   * for a service that must not follow its callers.
   * `APILENS_CONTINUE_TRACE_SAMPLING`.
   */
  continueTraceSampling?: boolean;
  /**
   * `Error.stackTraceLimit` applied at init (default 50, V8's own is 10) so
   * the exception log carries deep stacks. Never lowers a limit the app
   * already set higher.
   */
  stackTraceLimit?: number;
  /** `service_name` on spans (default: the app id). */
  serviceName?: string;
  getConsumer?: (req: unknown, res: unknown) => ApiLensConsumer | string | null | undefined;
};
