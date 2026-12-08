# 0012 — Trace-first observability: spans are the one trace primitive, exact dependency time rides on the request

**Context.** APILens stored spans only as the waterfall inside one request, and the only spans it read across requests were the GenAI ones behind the AI view (ADR 0011). So it could show that `GET /orders/{id}` is slow, and what it spent on an LLM, but not that it spends 70% of its time in Postgres, which downstream service fails under it, or what one slow trace looked like outside a request drawer. Sentry's model is the reference: traces are first-class, and Queries, Outbound requests and AI are views over the same spans. Sentry can do that because it derives metrics from every span before sampling. APILens samples detail at the SDK (M3: sampling never drops metrics, only detail), so a view computed from stored spans would be wrong by the sample rate. Plan: `docs/superpowers/plans/2026-12-05-trace-first-observability.md`.

**Decision.**
- **A span is the one trace primitive.** Database calls, outbound HTTP calls, queue operations and LLM calls are all spans in `api_spans`. No new per-kind detail table is added; `api_llm_calls` stays because cost needs token buckets no span carries (ADR 0011).
- **Exact numbers come from the request, not from spans.**
  - The SDK counts every database and outbound HTTP call a request makes, before the sampling decision, grouped by dependency, and sends the groups as `deps[]` on the request record. The request record is never sampled, so the numbers are exact at any sample rate.
  - A group is `(kind, system, target, operation)` with `calls`, `total_ms`, `max_ms`, `errors`. `kind` is `db`, `http`, `cache`, `queue` or `other`.
  - At most 50 groups per request. An SDK folds the smallest into one `other` group per kind; ingest does the same to a summary that arrives larger. Folding keeps per-kind calls and time exact and loses only the names.
- **The summary is stored on the request row**, as the parallel arrays `dep_kinds`, `dep_systems`, `dep_targets`, `dep_operations`, `dep_calls`, `dep_total_ms`, `dep_max_ms`, `dep_errors` of `api_requests` (the shape of the searchable-field arrays). It is written in the same insert as the request, so a request and its dependency time cannot disagree, and no new record type, sink path or batcher exists. This replaces the separate dependency table the plan first sketched.
- **Rollups** `api_deps_1m` (30 d) and `api_deps_1h` (400 d) unfold the arrays with `ARRAY JOIN`, keyed by app, environment, endpoint and dependency: requests that touched the dependency, calls, errors, total and max time, and a digest of the time one request spent in it. They share the `rollups_1m` and `rollups_1h` retention signals. There is no per-consumer rollup: the request rows carry consumer and summary together for 90 days, which is enough for "which consumer drives this dependency".
- **One dependency identity, normalised at ingest** (`internal/ingest/deps.go`), the same for a summary group and for a span:
  - `system` is lower-case with driver and convention aliases resolved (`postgres`, `psycopg2`, `asyncpg` → `postgresql`); HTTP is always `http`.
  - `target` is the database name, or for HTTP the remote host alone: no scheme, credentials, path, query or default port.
  - `operation` is one upper-case word (`SELECT`, `POST`); anything else is `OTHER`.
  - Both generations of the OpenTelemetry conventions are read (`db.system` and `db.system.name`, `http.method` and `http.request.method`).
  - `internal/ingest/testdata/deps_golden.json` is the contract; the SDKs test against the same table.
- **Spans carry API attribution.** `api_spans` gains `root_method`, `root_path`, `consumer_id`, `consumer_group`, `attribution` (`request`, `job` or empty), stamped by the SDK when the request ends, and `dep_kind`, `dep_system`, `dep_target`, `dep_operation`, set at ingest. A span therefore answers "which endpoint and consumer was this query for" without a join.
- **`api_traces` is the time-ordered index of traces.** `api_spans` is ordered by trace id, which opens one trace fast and lists a time range slowly. A materialized view folds every stored span into one row per trace and hour: start, end, span and error counts, apps and services, the root span, the request it served, and its database and HTTP calls. Its retention follows `spans`. It describes stored spans and is never used for exact numbers.
- **Slow requests keep their spans.** Like failed requests (M5), a request slower than a threshold keeps its child spans whatever the sample rate, so every slow endpoint has example traces. Default: on, twice the endpoint's recent p95 with a 1 s floor.
- **AI is one more view, not double counted.** LLM time and cost are read from `api_llm_*`. The SDKs do not put LLM calls in `deps[]`, and ingest does not name a GenAI span a dependency.
- **OTLP.** Client and producer spans from OpenTelemetry get the same `dep_*` identity. OTLP HTTP server spans already become request rows (`internal/ingest/otlp_requests.go`); their dependency summary and span attribution are derived after the fact by the reconcile job, generalised from the LLM one (plan P8). Until then an OTLP-only app has dependency spans but no exact dependency numbers.
- **Not a general APM.** No custom spans API, no profiling, no service map beyond what a request's trace shows. The unit stays the API request.

**Consequences.**
- "Where does this endpoint spend its time" is exact at a 1% sample rate, for one extra array set on rows that already exist. A request with no dependencies stores eight empty arrays.
- Cardinality is bounded per request (50 groups), not per project. A project that calls a database per tenant makes one rollup row per tenant, endpoint and minute. The fold keeps one request cheap; a per-project budget is future work if it is needed.
- A retried request batch double-counts dependency time exactly as it double-counts requests.
- SDKs older than this ADR send no `deps[]` and no span attribution: their endpoints show no dependency breakdown rather than a wrong one.
- Per-call latency percentiles are not exact: the summary carries a total and a maximum per group, not each call. The rollup's digest is of time per request. Per-call distributions come from the sampled spans and are labelled as such.

**Storage.** Measured on 2026-12-07 with `test/fixtures/traces/storage_integration_test.go` (ClickHouse 26.8 in a test container, the migrations' default codecs, one part per table after `OPTIMIZE ... FINAL`, sizes from `system.columns`). The load is the six fixture traces of `test/fixtures/traces/` sent through the ingest handlers 10 000 times with a fresh trace id each round, spread over 40 minutes: 70 000 requests with 130 000 dependency groups (1.86 per request) and 450 000 spans.

| Load | Columns | Compressed | Uncompressed |
|---|---|---|---|
| Requests without `deps[]` | the eight `dep_*` arrays of `api_requests`, all empty | 0.29 B/request | 64.00 B/request |
| Requests, every round identical | same | 0.67 B/request | 145.29 B/request |
| Requests, each group's time scaled by a random factor (0.5 to 1.5) per request | same | 17.99 B/request (9.7 B/group) | 145.29 B/request |
| 20 000 requests of 50 groups (the cap), times varied the same way | same | 498.02 B/request (10.0 B/group) | 2 264.02 B/request |
| Spans | `root_method`, `root_path`, `consumer_id`, `consumer_group`, `attribution`, `dep_kind`, `dep_system`, `dep_target`, `dep_operation` of `api_spans` | 1.18 B/span | 52.17 B/span |

Nearly all of the compressed size is `dep_total_ms` and `dep_max_ms` (1.23 MB of 1.26 MB in the varied load): identities repeat and compress away, times do not. The cost is therefore about 10 B per dependency group per request, and a request with no dependencies costs under 1 B.

Limits of the measurement: six endpoints, two apps, two consumers and a handful of targets, so the string columns (`dep_targets`, `root_path`, `consumer_id`, `dep_target`) compress better here than they will with real cardinality; the times are uniformly random to three decimals, which compresses worse than real latencies are likely to; in the 50-group load every group is one call, so `dep_max_ms` equals `dep_total_ms`. Not measured: the dependency rollup tables, `api_traces`, skipping indexes and marks, the spans that slow-trace keep adds, Kafka, and any real workload.
