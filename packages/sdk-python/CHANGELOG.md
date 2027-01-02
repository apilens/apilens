# Changelog

## Unreleased

- Idempotent ingest: every request, span and log batch is sent with an
  `Idempotency-Key` header, a random key made when the batch is first sent
  and reused on every retry of that batch, so a batch whose response was
  lost (a timeout after ingest stored it) is not stored twice. A retried
  batch is re-sent with exactly its own records; records queued after it go
  in the next batch under a new key. Ingest's `409`
  `{"error":"idempotency_conflict"}` (the first attempt is still being
  processed) is retried like a `503`, honouring `Retry-After`; any other
  `409` is still dropped as `non_retryable`.
- Exception traces carry source context: `capture_source_context`
  (`APILENS_CAPTURE_SOURCE_CONTEXT`, on by default) adds a `Context:`
  section under each of the innermost 10 frames, up to 5 lines before and
  after the line that ran, the line that ran marked with `>`, each line
  masked like log text and capped at 200 characters. It comes before
  `Locals:`. Off under the `metadata` and `redacted` profiles; source that
  cannot be read adds nothing.

## 0.5.0 (2026-12-24)

- Application logs (ADR 0025): `capture_logs` (`APILENS_CAPTURE_LOGS`) now
  takes a level: `"errors"` (the default, unchanged), `"warning"`, `"info"`
  or `"debug"`; `"off"` still disables the handler. `"error"` and `"warn"`
  are accepted. A record must still pass its own logger's level; the SDK
  never changes the app's logging configuration. Every log the handler sends
  now carries:
  - `request_span_id`, the span id of the request it was written in, so the
    dashboard can show that request (and its headers and bodies) next to
    the log. It is set even when `capture_spans` is off.
  - `message_template`, the format string of a record logged with
    arguments, and the arguments as `message.parameter.<n>` attributes
    (`<name>` for a mapping).
  - The fields passed with `extra=` as attributes (at most 32). Numbers,
    booleans, mappings and lists are sent as JSON values, anything else as
    text cut at 512 characters.
  - `origin` (`auto.log.stdlib`) and `code` (file, line, function).
  Attributes are masked as before. `LogRecord.attributes` may now hold
  non-string values.

- Removed: LLM / AI-call capture. `instrument_llm_calls`, `set_conversation`
  and `set_agent` are gone, as are the `capture_llm_calls`,
  `capture_llm_content`, `llm_hosts`, `inject_stream_usage` and
  `llm_calls_path` options (and `APILENS_CAPTURE_LLM_CALLS`,
  `APILENS_CAPTURE_LLM_CONTENT`, `APILENS_INJECT_STREAM_USAGE`), the
  `llm_content_overflow` drop reason and the `POST /v1/llm-calls` upload.
  Calls to LLM providers are now ordinary outbound HTTP spans and
  dependencies. `apilens.job()` stays: it now only opens a job trace, and
  Celery tasks are job roots whenever spans are on. The thread-pool context
  patch (`APILENS_PROPAGATE_THREAD_CONTEXT`) is gone with it.
- Span weights and trace-consistent sampling (ADR 0018): the `sample_rate`
  decision is now made from the trace id (its last 13 hex digits against
  `rate * 2**52`) instead of a random draw, so services that share a trace
  keep or drop it together. Outbound calls send the trace's rate as
  `tracestate: apilens=r:<rate>` next to `traceparent`, and a service that
  receives one decides with it instead of its own `sample_rate` and passes it
  on; the new option `continue_trace_sampling`
  (`APILENS_CONTINUE_TRACE_SAMPLING`, default on) turns that off. The remote
  policy still caps the rate a service decides at. The outbound `traceparent`
  flag is now truthful: `-01` when the request's detail was kept at request
  start, `-00` otherwise. Spans carry `sample_rate` when it is below 1: the
  rate the request was decided at, and 1 (omitted) for a failed request and
  for a slow request kept by `keep_slow_traces`. A probability returned by
  `sample_on_request` or `sample_on_response` is decided from the trace id
  too. The heartbeat policy gains `keep_slow_traces` and `slow_trace_ms`
  (1000 to 600000), which can only turn slow keeping off and raise the 1 s
  slow floor. New helper `apilens.current_tracestate()` for propagating by
  hand.

- Dependency summary and slow traces (ADR 0012): every request record carries
  `deps`, the database statements and outbound HTTP calls the request made,
  counted per dependency (kind, system, database or host, operation) with
  calls, total and slowest time, and errors. It is never sampled, so time per
  dependency is exact at any `sample_rate`; at most 50 groups per request, the
  rest folded into one `other` group per kind. Statement text, URLs and
  parameters are not part of it. Spans now carry the request they ran in
  (`attribution: "request"`, `root_method`, `root_path`, `consumer_id`,
  `consumer_group`). A request slower than twice its endpoint's recent p95,
  and slower than 1 s, keeps its spans even when sampling dropped its detail
  (its headers and bodies stay dropped). New options `capture_dependencies`
  (`APILENS_CAPTURE_DEPENDENCIES`, default on) and `keep_slow_traces`
  (`APILENS_KEEP_SLOW_TRACES`, default on).
