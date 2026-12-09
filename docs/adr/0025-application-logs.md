# 0025 — Application logs: every level, stamped with the API request they ran in, read next to that request's payload

**Context.** Today APILens takes logs, but only error logs.

- The Python handler, the Java appenders and the JS automatic log send ERROR records with an exception and the automatic 5xx/exception log. The Python model says the log record "is not a general application-logging API".
- `/v1/logs` and `/otlp/v1/logs` accept any level, and `api_logs` stores them for 90 days.
- The only places that read them are the trace timeline, the request drawer and Issues.
- There is no page to search them, no read API and no attribute index.

Teams keep a second logging tool for the INFO and WARN lines that explain *why* a request did what it did.

Research behind the decision: the log data model of OpenTelemetry and of the common hosted logging products: their SDK specs, ingest pipelines, storage, log explorer pages and SDK options for Python, JavaScript, Go and Java.

**What the common logging products get right, and is adopted:**

- **The record.** A log is a flat record: time, trace id, span id, level, severity number, message and typed attributes. The message template and its parameters are kept next to the rendered message.
- **Trace id.** Every log carries a trace id, even with tracing off.
- **SDK batching and drops.** SDKs buffer (100 logs or 5 s, 1000 queued at most). They count what they drop, and offer one hook to change or drop a log before it is sent.
- **No surprise volume.** Integrations with logging libraries are off until the user turns them on.
- **Server-side scrubbing.** Ingest scrubs body and attributes whatever the SDK did.
- **The page.** It has:
  - an attribute key catalog behind autocomplete
  - inline attribute tree with filter, exclude, add column and group by on every value
  - "view in trace context" and "view in time context"
  - live tail with stated stop rules
  - keyset paging
  - all state in the URL

**What they do not do, and APILens does:**

- A log in those products has no HTTP context. It has no endpoint, method, status or consumer unless the user adds them, and no request or response body or headers at all. APILens already captures the request with its payload. A log written while serving a request is the most useful when you can see that request.

**What they do that is not copied:**

- Per-GB pricing.
- The 40-bucket hashed attribute layout and the downsampled tiers.
- Dropping a log over the size limit instead of trimming it.
- Case-sensitive, message-only free text.
- One colour for error and fatal.
- Emailed exports.

**Decision.**

*The record stays in `api_logs`, widened.*

- `/v1/logs` and `/otlp/v1/logs` keep their contract (ADR 0003). The new fields are optional.
- New columns:
  - `log_id` (UUIDv7, stamped at ingest when absent)
  - `severity_number` (OTel 1–24)
  - `message_template`
  - `origin`
  - `request_span_id`
  - `attr_number Map(LowCardinality(String), Float64)` and `attr_bool Map(LowCardinality(String), Bool)`, next to the existing string map
  - `observed_at`
  - `code_file`, `code_line`, `code_function`
- `level` keeps its five stored values plus `TRACE`, so the error rollups and Issues are untouched. `severity_number` is what sorts and filters by threshold.

*A log points at its request.*

- Inside a request, the SDK stamps `request_span_id`, the span id of the request row: the server span the middleware opened. Logs already carry endpoint method, path, status and consumer.
- `(trace_id, request_span_id)` plus the log time finds the one `api_requests` row. Its id is the same `(ms, trace_id, span_id)` the request drawer uses.
- A log written outside a request (a worker, a cron job, startup) has no request and says so.
- OTLP logs get the link when the sender's span is the server span of a captured request; otherwise they link by trace only.

*The payload is read, not copied.*

- The log detail fetches the linked request's headers and bodies from `api_requests` at read time. It goes through the same capture policy, redaction, bodies retention and project access checks as the request drawer.
- A log never stores a copy of a body. This keeps one place to redact, one retention clock (`bodies`) and one size cap.
- When the body was not captured (policy), has expired (bodies retention) or the request was not found, the panel says which.

*Levels and volume.*

- **SDK default.** The SDK default stays `capture_logs="errors"`, so upgrading never changes volume. Users opt in to a level (`"warning"`, `"info"`, `"debug"`).
- **Server-side policy.** A per-app server-side log policy can only narrow what is stored. It has a minimum level and drop rules by logger. This follows the M3 rule that remote policy only narrows.
- **Sampling.** Logs are not sampled. ERROR and above are never dropped by policy, which follows M5.

*Privacy.*

- **At ingest.** The ingest role runs the same `redactLogs`, privacy policy and `redactSecrets` over the message and every attribute it already runs today.
- **In the SDK.** The SDK applies its `redact_body_fields` / `redact_headers` key patterns to log attribute keys too.
- **Not captured.** No client IP is taken from a log. A user or consumer identity comes only from the request context the SDK already has.

*Limits.*

- Message: 8 KiB, cut head and tail as today.
- Attributes: 64 attributes, 64-char keys, 512-char string values. Numbers and booleans are kept typed.
- A nested value is flattened to dotted keys, up to depth 4.
- A record over the limits is trimmed, never dropped.

*Retention and purge.* Logs keep the `logs` retention signal (default 90 days). New tables join `purge/tables.go`.

*Billing* is out of scope for this ADR. The pricing plan does not meter logs. A log-volume fair-use line is an open question for the pricing doc, decided before Cloud turns INFO logs on by default.

**Consequences.**

- **Positive:**
  - One page answers "what did my code say while serving this call, and what was the call".
  - Existing error logs, Issues and the trace timeline keep working unchanged.
  - OTLP users get the page without our SDK.
- **Negative:**
  - The detail view makes a second query (to `api_requests`).
  - Logs written outside a request have no payload to show.
  - Opting in to INFO can multiply ClickHouse volume, and there is no meter yet.
- **Revisit if:**
  - log volume makes the `api_logs` sort key (`level` before `timestamp`) slow for time-ordered reads across levels; or
  - customers need log-to-metric rollups or per-tenant retention.
