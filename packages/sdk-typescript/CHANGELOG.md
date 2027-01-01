# Changelog

## Unreleased

- Idempotent ingest: every request, span and log batch is sent with an
  `Idempotency-Key` header, a random key made when the batch is created and
  reused on every retry of that batch, so a batch whose response was lost (a
  timeout after ingest stored it) is not stored twice. Ingest's `409`
  `{"error":"idempotency_conflict"}` (the first attempt is still being
  processed) is retried like a `503`, honouring `Retry-After`; any other
  `409` is still dropped as `non_retryable`.
- Fixed: `captureException`, `currentTraceId()` and the other helpers
  imported from `apilens-js-sdk` did nothing next to an adapter imported from
  `apilens-js-sdk/express` (or `/fastify`, `/koa`, ...): every entry point
  is bundled on its own and kept its own client and request context. The
  live client, the request context and the set of reported errors are now
  one per process, shared by every entry point.
- Application logs (ADR 0025). `captureLogs` (`APILENS_CAPTURE_LOGS`) sets
  the lowest level of app logs shipped to `/v1/logs`: `"errors"` (the
  default), `"warning"`, `"info"` or `"debug"`; `"off"` ships none. Three
  ways in, all at that level:
  - `logger.info("order {id} paid", { id: 42 })` (and `trace`, `debug`,
    `warn`, `error`, `fatal`, `createLogger(name)`, `logger.child(name)`).
    `{name}` placeholders are filled from the attributes and the message
    before filling is sent as `message_template`. An `Error` attribute makes
    it an `apilens.exception` log with the full exception.
  - `logStream()`, a writable for pino, bunyan and winston JSON lines; the
    record's own fields become attributes and a serialised `err` becomes the
    exception.
  - `console.*` with the new `captureConsole: true` (default false). A
    format string is kept as the template and its arguments as
    `message.parameter.<n>`; the calls still print.
  Inside a request each log carries the request's trace and its
  `request_span_id` (the span id of the request row), so the dashboard shows
  the request and its payload next to the log; that needs `captureSpans`.
  Numbers and booleans in attributes stay typed. An error already sent by
  the middleware or `captureException` is not sent again, and the SDK's own
  diagnostics are never shipped.
- Every log now carries `origin` (`auto.http` for a failed request's error
  log, `manual.capture_exception`, `auto.process` for uncaught errors,
  `auto.log.*` and `manual.logger` for app logs) and `request_span_id`.

- Removed: LLM / AI-call capture. `instrumentLlmCalls`, `job`, `setAgent`,
  `setConversation`, `MAX_LLM_CALLS_PER_REQUEST`, `ApiLensGenAiSpanProcessor`,
  `genAiCallRecord` and the `ApiLensLlm*` types are gone, as are the
  `captureLlmCalls`, `captureLlmContent`, `llmHosts`, `injectStreamUsage` and
  `llmCallsPath` options (and `APILENS_CAPTURE_LLM_CALLS`,
  `APILENS_CAPTURE_LLM_CONTENT`, `APILENS_INJECT_STREAM_USAGE`), the
  `llm_content_overflow` drop reason, the `llm_calls` signal and the
  `POST /v1/llm-calls` upload. Calls to LLM providers are now ordinary
  outbound HTTP spans and dependencies.
- Trace-consistent sampling and span weights (ADR 0018). The sampling
  decision is now a function of the trace id instead of a random draw: the
  last 13 hex digits of the trace id, as a number, are compared with
  `rate * 2^52`. Every SDK uses the same rule, so services at the same rate
  keep the same traces and a lower rate keeps a subset. The remote policy's
  `sample_rate` is part of that one decision, made when the request arrives
  (`min(rate, remote sample_rate)`), not a second draw when the record is
  captured.
  - Outbound calls that carry `traceparent` now also carry
    `tracestate: apilens=r:<rate>`, the trace's rate, in front of any members
    already set. A service that receives it decides with that rate in place
    of its `sampleRate` and passes it on. New option `continueTraceSampling`
    (`APILENS_CONTINUE_TRACE_SAMPLING`, default on) turns that off.
  - The outgoing `traceparent` flag is truthful: `-01` when the request's
    detail was kept when it arrived, `-00` when it was dropped. It was always
    `-01` before.
  - Spans carry `sample_rate`, the probability the request's detail was
    stored, left out when it is 1 (no sampling, a failed request, a slow
    request kept as a slow trace, a `sampleOnRequest` that returned `true`).
  - Fixed: a slow request that only the remote policy's `sample_rate` dropped
    lost its spans. It now keeps them like any other slow request.
  - The remote policy can turn slow traces off (`keep_slow_traces: false`)
    and raise the slow floor (`slow_trace_ms`, 1000 to 600000). It only
    narrows: it cannot turn slow traces on or lower the 1 s floor.
  - New exports `traceSampled`, `parseTracestateRate`, `buildTracestate`,
    `formatSampleRate` and `currentTracestate`; `formatTraceparent` takes an
    optional third argument `sampled`.
- Dependency summary and slow traces (ADR 0012): every request record carries
  `deps`, the database statements and outbound HTTP calls the request made,
  counted per dependency (kind, system, database or host, operation) with
  calls, total and slowest time, and errors. It is never sampled, so time per
  dependency is exact at any `sampleRate`; at most 50 groups per request, the
  rest folded into one `other` group per kind. Statement text, URLs and
  parameters are not part of it. Spans now carry the request they ran in
  (`attribution: "request"`, `root_method`, `root_path`, `consumer_id`,
  `consumer_group`). A request slower than twice its endpoint's recent p95,
  and slower than 1 s, keeps its spans even when sampling dropped its detail
  (its headers and bodies stay dropped). New options `captureDependencies`
  (`APILENS_CAPTURE_DEPENDENCIES`, default on) and `keepSlowTraces`
  (`APILENS_KEEP_SLOW_TRACES`, default on).
- LLM content capture (P8.2), opt-in: `captureLlmContent`
  (`APILENS_CAPTURE_LLM_CONTENT`, default off) adds `content` (the prompt
  messages and the reply, normalised across OpenAI chat / Responses,
  Anthropic, Gemini, Bedrock Converse and Ollama chat) to chat-like call
  records of requests sampled in. Base64 media become size + SHA-256 markers,
  emails and API keys `[redacted]`, JSON tool arguments and results get the
  `redactBodyFields` rules; 64 KB per string, 256 KB per call. A request's
  LLM calls now go out after its record is queued, with its final sample
  decision. JSON texts are redacted value by value (keys, and JSON nested in
  strings up to depth 3, included); JSON escapes count as word boundaries;
  Stripe and Google API keys are redacted too; the caps keep the reply,
  the system prompt and the newest messages; a request already sampled out
  reads no content, and holds at most 1 MiB of it while unrecorded (new drop
  reason `llm_content_overflow`). The shared LLM capture state moves to
  version 3.
- AI calls (ADR 0011): calls to LLM providers (OpenAI, Azure OpenAI,
  Anthropic, Gemini, Vertex, Bedrock, Mistral, Groq, OpenRouter, Cohere,
  Ollama, ...) are read on the global `fetch` and on `http`/`https` and sent to
  `POST /v1/llm-calls` with their model, non-overlapping token buckets, gateway
  cost, latency, time to first token, finish reason, error code and tool
  names, plus the endpoint and consumer of the request that made them (stamped
  when the request is recorded, so a late `setConsumer` counts). Streams (SSE,
  NDJSON, Bedrock event streams) are read as the app reads them, byte for byte;
  usage a stream does not report is estimated and flagged. Never sampled; a
  request keeps 500 calls and sums the rest into overflow rows. New `job()`,
  `setConversation()`, `setAgent()` and `instrumentLlmCalls()`; new options
  `captureLlmCalls` (`APILENS_CAPTURE_LLM_CALLS`), `llmHosts`,
  `injectStreamUsage` (`APILENS_INJECT_STREAM_USAGE`) and `llmCallsPath`. An
  ingest server without `/v1/llm-calls` (404) pauses it for 10 minutes, then
  it is tried again. The hooks, settings and attribution context are shared by
  every bundled entry point, so importing the root and an adapter records a
  call once. Heartbeat
  drop reports gain an `llm_calls` signal.
- Runtime resources (M7): every heartbeat carries `identity` (host, container
  id, Kubernetes pod / namespace / node, platform, region, process start) and
  `resources` (contract v1): process CPU and memory (RSS, PSS / USS, threads,
  fds), the container's cgroup v1 / v2 CPU, throttling, memory and OOM kills,
  event loop delay and utilization, heap and GC, `pg` / mysql2 pools and the
  top 20 processes of the container (never command lines). Sampled every 15 s
  from an unref'd timer on the main thread only; edge runtimes send
  `capabilities: []`; serverless freezes are flagged `freeze_gap`. New options
  `captureResources` (`APILENS_CAPTURE_RESOURCES`), `resourcesIntervalMs`
  (`APILENS_RESOURCES_INTERVAL`, seconds) and `captureProcessList`
  (`APILENS_CAPTURE_PROCESS_LIST`); the heartbeat policy's `resources` can
  only narrow them.
- Every request record carries `instance_id`, the heartbeat's process id, so
  latency and errors split per instance.
- Database spans: every `pg` and `mysql2` statement run while handling a
  request becomes a `db` child span with `db.system`, `db.operation` and an
  obfuscated `db.statement` (literals replaced by `?`, comments removed, cut to
  2 KiB). Prisma: `instrumentPrisma(prisma)` returns an extended client that
  traces model and raw operations. New option `captureDbSpans` (default true).
- The per-request span cap rises from 256 to 2,000 (`MAX_SPANS_PER_REQUEST`)
  and spans past it are no longer lost silently: they are counted as
  `span_cap` drops and reported in the heartbeat.
- Errors outside a request: on Node the client ships `uncaughtException` and
  `unhandledRejection` as ERROR exception logs and flushes them before the
  process exits (`captureUnhandled`, default true). Node's exit behaviour is
  kept: a crash still crashes (exit code 1) after the flush, the
  `--unhandled-rejections` mode is honoured and an app listener stays in
  charge. New `captureException(err, { level })` ships an error the app
  caught, tied to the current request's trace.
- Errors handled by the app's own error handlers still ship their stack: an
  Express error middleware (in the app or a sub-router, also one that swaps
  the error), a Fastify `setErrorHandler`, a NestJS exception filter (errors
  from handlers, guards, pipes and Nest middleware), a Koa try/catch error
  middleware and Hono `onError`. The error closest to where it was raised is
  the one reported, once per request.
- Full exception payload: the exception log renders `name: message`, the
  stack, every `Caused by:` from `error.cause` (depth 10, cycle-safe) and
  every `AggregateError` member; a non-`Error` throw sends `String(value)`
  plus a JSON preview. The payload cap rises from 8,000 chars (head only) to
  64 KiB keeping head and tail. New log attributes `exception.type`,
  `exception.message`, `exception.chain_depth`. New `stackTraceLimit` option
  (default 50) raises `Error.stackTraceLimit` at init unless the app already
  set it higher.
- Errors are never sampled: a request whose handler threw (whatever status
  the app answered) or that answered 5xx is always kept, with its spans and
  error log, whatever `sampleRate`, `sampleOnRequest`, `sampleOnResponse` or
  the remote sample rate say. Remote `enabled: false` still turns capture off.
- The error log is sent for every thrown error, ERROR for a 5xx and WARN
  below 500, and no longer depends on span capture (`captureSpans: false` /
  `APILENS_CAPTURE_SPANS=false` send it without a trace id).
- No silent loss: a failing batch is retried with backoff for up to
  `maxRetrySeconds` (default 300) instead of 3 attempts (`maxRetries` is now
  an optional cap); one batch retries at a time. Drops are counted per signal
  (`client.signalDropCounts()`) and sent in the heartbeat's `dropped` field
  until a heartbeat is accepted. The span and log queues are bounded by
  `maxQueueBytes` too, and an oversize span or log is truncated (`payload`
  and `message` head and tail kept, then attributes) instead of dropped. A
  200 that leaves records out (`invalid` / `rejected`) counts them as
  `server_rejected`. On Node the client flushes on `beforeExit`, `SIGTERM`
  and `SIGINT` (`flushOnShutdown`, default on; the signal is raised again
  when the app has no listener of its own), and `handleShutdown` is bounded
  by `shutdownTimeoutMs` (default 5000); still-queued records count as
  `shutdown`.

- Koa middleware (`apilens-js-sdk/koa`: `apiLensKoa`, `instrumentKoa`,
  `setConsumer`) with the route template from `@koa/router`'s
  `ctx._matchedRoute` and the `routers` option's routes in the metadata report.
- Hono middleware (`apilens-js-sdk/hono`: `apiLensHono`, `instrumentHono`,
  `setConsumer`) with the route template from `c.req.routePath`, for Node,
  Bun, Deno and edge runtimes. Its entry point imports no `node:` module.
- Runtime feature detection (`src/runtime.ts`): the capture core finds Node
  builtins at runtime (registered by the Node entry points, else
  `process.getBuiltinModule`) and falls back to `CompressionStream`, Web
  Crypto and a synchronous trace context without them.
- `flushMode: "inline"` client option and `client.flushInline()`: no timers;
  records, a due heartbeat and the metadata report are sent per request
  (the Hono adapter's default on an edge runtime, via `waitUntil`).
- `packageVersion()` also finds packages whose `exports` hide `package.json`.

- Fastify plugin (`apilens-js-sdk/fastify`: `apiLensFastify`, `instrumentFastify`,
  `setConsumer`) on `onRequest` / `onSend` / `onError` / `onResponse`, with the
  route template from `request.routeOptions.url` and the app's routes in the
  metadata report.
- NestJS module (`apilens-js-sdk/nestjs`: `ApiLensModule.forRoot()`,
  `ApiLensInterceptor`, `setConsumer`, `APILENS_CLIENT`) that instruments the
  Express or Fastify platform underneath Nest; reported as framework `nestjs`.
- The request capture core (`src/capture.ts`) is shared by all adapters.
- Tracing: W3C `trace_id` / `span_id` on every record (an incoming
  `traceparent` is continued), a `server` span per request and child `http`
  spans for outbound `http`/`https`/`fetch` calls (with `traceparent`
  propagated) sent to `POST /v1/traces`, and an ERROR log with the stack on
  an unhandled error or 5xx sent to `POST /v1/logs`. `captureSpans: false` /
  `APILENS_CAPTURE_SPANS=false` turn it off; `serviceName` names the spans.
- `APILENS_*` env-var config loader (`src/env.ts`, same names and syntax as
  the Python SDK) for the client and the Express middleware; precedence is
  explicit option > env var > default. `loadEnvConfig()` / `resolveConfig()`
  are exported.
- `captureProfile: "metadata" | "redacted" | "full"` (also
  `APILENS_CAPTURE_PROFILE`) presets; individual flags win over the preset.
- `maskRequestBody` / `maskResponseBody` callbacks `(info, body: Buffer) =>
  Buffer | null` run before the regex field masking; `null`, a throw or a
  non-Buffer return store `[masked]`.
- Content-type aware body capture: JSON, `text/*` and form bodies only (form
  bodies masked field by field); multipart and binary bodies are stored as
  `[<content-type>, N bytes omitted]`. `captureContentTypes` overrides the list.
- Records carry `raw_path`: the exact path plus the query string, with
  matching query-param values redacted.
- `path` is the matched route template, read when the response is sent, with
  mounted routers (`req.baseUrl + req.route.path`) and `:name` → `{name}`.
- Unmatched paths are parametrized by the id/uuid/ulid/hash heuristic (same as
  the Python SDK); `parametrizePaths: false` or `APILENS_PARAMETRIZE_PATHS=false`
  turns it off.
- `POST /v1/heartbeat` on start, every 60 s (`heartbeatIntervalMs`) and a
  final one on shutdown, with `stats()`; `sendHeartbeat` /
  `APILENS_SEND_HEARTBEAT` turn it off.
- `POST /v1/metadata` once per process: Express version, Node version, route
  templates and the effective config; `sendMetadata` /
  `APILENS_SEND_METADATA` turn it off.
- The remote capture policy from the heartbeat is applied and can only narrow
  capture (`client.remotePolicy`, `client.isCapturing()`).

## 0.1.1 - 2026-02-19

- Fixed `ingestPath` URL resolution behavior:
  - relative `ingestPath` values (e.g. `ingest/requests`) now resolve under `baseUrl` path
  - leading-slash `ingestPath` values (e.g. `/ingest/requests`) remain host-root for backward compatibility
  - absolute `ingestPath` URLs are used as-is
- Fixed build packaging so published artifacts are consumable in real apps (CJS + ESM).
- Added/expanded tests for ingest URL resolution and Express integration flows.
