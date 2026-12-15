# Trace-first observability: implementation plan

**Status:** proposed, 2026-12-05. Decisions T1–T10 below need sign-off before P0 starts.

**Goal:** Make traces a first-class signal, the way mature tracing platforms structure them: every span is
stored and searchable on its own, DB, outbound HTTP and AI are views over the same traces, and
every view is tied back to the API (endpoint, consumer, app) with links both ways. Today a span
is only visible inside one request's drawer, and only AI has its own page and per-endpoint numbers.

**Builds on:** ADR 0011 and `docs/superpowers/plans/2026-12-01-ai-call-observability.md`
(P0–P9, merged to `main-sandbox`). Nothing in that work is undone.

> **2026-12-09:** the AI module was removed from the codebase to be redesigned from scratch (ADR 0011 withdrawn, its plan deleted). The AI parts of this plan (T10, P2.5, P8.1's LLM paths, P9) describe work that no longer exists.

**Tech stack:** Go (ingest, query, ClickHouse, River jobs), the Python, TS and Java SDKs, and
Next.js `apps/ui`. Target branch: `main-sandbox`.

## Where we are today (checked on `main-sandbox` at `2f2f7355`)

| Piece | State |
|---|---|
| `api_spans` | Exists, 90 d retention, ordered by `(project_id, trace_id, timestamp, span_id)`. Good for one waterfall, unusable for "list traces from the last hour" |
| SDK spans | Automatic only: root `server` span, `http` and `db` child spans. Dropped when the request's detail is sampled out, kept when the request fails |
| OTLP | `/otlp` accepts spans and logs. A span never creates a request row |
| Span reads | One query by `trace_id` (`internal/query/handlers.go`), plus AI sessions and tools |
| AI | Own never-sampled rows (`api_llm_calls`), rollups per endpoint and consumer, pending + reconcile job (`internal/llmreconcile`), AI view |
| Missing | A traces view, any search across traces, DB and HTTP numbers per endpoint or consumer, traces with no request, a shareable trace page |

## How this maps to the reference model

| Reference model | This plan | Same or different |
|---|---|---|
| One span store, the request is the root span | `api_spans` is the trace store, the `server` span is the root (T1) | Same |
| Trace explorer and trace page | **Traces** view and `/project/x/traces/<trace_id>` (T7) | Same |
| Insights: Queries, Outbound requests, AI Agents as filters over spans | **Queries** and **Outbound** tabs under Performance, the AI view stays (T7) | Same shape |
| Numbers are scaled up from sampled spans | Numbers come from a never-sampled per-request summary (T2) | **Different on purpose**: ours are exact |
| "User" on a span | Endpoint, consumer and app written onto every span (T3) | **Different on purpose**: this is our angle |
| AI is only a span | AI stays its own row and is also a span (ADR 0011) | Different, already decided |
| Custom spans, profiling, frontend traces | Not in scope (T8) | Deliberately left out |

## Decisions

**T1. The span is the one trace primitive.** `api_spans` is the trace store for every kind
(`server`, `db`, `http`, `llm`, `job`, `internal`). LLM calls stay as their own rows as well
(ADR 0011), sharing `trace_id` and `span_id` with their span.

**T2. Exact numbers come from a per-request dependency summary, never from sampled spans.**
Before the sample decision, the SDK folds the request's child spans into groups of
`(kind, system, target, operation)` with a call count, total duration, max duration and error
count, and sends them with the base request row, which is never sampled. They are stored on the
request row as parallel array columns, and materialised views unfold them into the rollups. Same rule as M3 and
D3: sampling never drops metrics. Spans are the detail and the examples. The summary is the
arithmetic. At most 50 groups per request, the rest folded into one `other` group.

**T3. Every span carries its API attribution.** `api_spans` gains `root_method`, `root_path`,
`consumer_id`, `consumer_group` and `attribution` (`request`, `job`, `none`). The SDK writes
them when the request ends (as D4), so a consumer set late still counts. OTLP spans get them
from the reconcile job (T5).

**T4. A trace index makes traces listable.** A new `api_traces` table holds one row per trace:
start, duration, root endpoint, app, environment, consumer, span count, error flag, and which
kinds it contains. It is ordered by time and filled by a materialised view over `api_spans`.
Span search by dependency reads `api_spans` by time range and its `dep_*` columns; no projection
yet (add one when a project's span volume makes that read slow).

**T5. One reconcile job for all spans.** `internal/llmreconcile` is generalised into a trace
attribution job: it links OTLP spans to their request through the span tree, and marks the rest
`job` or `none`. The LLM rules it has today (exactly-once move, twins, poison handling) are
kept as they are.

**T6. Slow requests keep their spans.** The SDK already holds a request's spans until it knows
whether the request failed. The same hold keeps spans for a request slower than a threshold
(default: 2× the endpoint's recent p95, floor 1 s), so the traces people open are there.

**T7. UI structure.** Under Monitor: a new **Traces** view. Performance gains **Queries** and
**Outbound** tabs. The AI view stays. Every one filters by endpoint, consumer and app, and
every row links to a shareable trace page.

**T8. This is not a general APM.** No custom span API (removed in SDK 0.3.0, stays removed),
no profiling, no browser traces, no infrastructure traces. Every chart answers a question
about an API.

**T9. A dependency's identity is normalised at ingest.** `kind` (db, http, cache, queue, other),
`system` (postgresql, redis, http…), `target` (database name or remote host) and `operation`
(the verb only: `SELECT`, `GET`; never a statement or a path, which keeps cardinality bounded). Mapped from OTel `db.*`,
`http.*`, `server.address` and `messaging.*`. One golden table shared by Go and the three SDKs.

**T10. AI time is read from the AI rollups, not counted twice.** In the per-endpoint time
breakdown, the `llm` share comes from `api_llm_1h`. The dependency summary skips spans that
have an LLM call row.

## Decisions taken on the open questions

1. **OTLP-only services.** An OTLP HTTP `SERVER` span already becomes a request row
   (`internal/ingest/otlp_requests.go`). Its dependency summary and span attribution are derived
   in P8, not at ingest.
2. **Slow-keep default (T6).** On by default (`keep_slow_traces`): 2× the endpoint's recent p95
   (last 100 requests, at least 20), floor 1 s.
3. **Queues and caches.** After DB and HTTP. Ingest already accepts and normalises both kinds.
4. **No per-consumer dependency rollup.** Consumer questions are answered from the request rows
   (`dep_*` arrays) when a page needs them.
5. **Cardinality.** 50 groups per request, folded into one `other` group per kind above that.
   No per-project budget is enforced; the operation being a verb keeps the space small.

## Status (2026-12-07)

Every task below is built on branch `feat/traces-p0-p1` (PR #1176), each with the limits
written on its own line. What is still open:

- The slow threshold through the remote policy (P2.4).
- The Traces list in the UI pages by offset; the keyset cursor is on the API only (P5.1).
- The duration histogram takes a click on a bar, not a click-drag (P5.4).
- Dependency numbers sit in the Traces view's Dependencies tab, not in separate Queries and
  Outbound tabs under Performance or on the Apps overview (P4.6, P6).
- The rollups keep no per-call quantile, so tables show average and max, not p95 (P4.1, P6.1).
- SDK releases are not cut (P10.5).
- Spans stored before migration 00017 are not attributed after the fact (P8.2).
- The edge-case differences between SDKs listed in `test/fixtures/traces/README.md` (P7.5).
- No page was looked at in a browser, and biome was not run.

## Global constraints

- Request counts, error rates and existing rollups must not change. A dependency is never a
  request row.
- The dependency summary is never sampled (T2). A missing value is NULL, not 0.
- Instrumentation never breaks the user's call. Every hook has a fault-injection test.
- SQL is obfuscated in the SDK before it leaves the process. Existing redactors apply to span
  attributes.
- Gates: `go test`, `vitest`, `tsc`, `biome`, pytest, JUnit, plus screenshots for UI work. No
  Playwright e2e specs.
- UI is built one component at a time. Each UI task is offered on its own and the user picks
  the next. No affordances for parts not built yet.
- No real email or OTP in any test or agent run.

## Phase overview

| Phase | Outcome | Depends on |
|---|---|---|
| P0 | Decisions frozen, ADR merged, golden table and fixtures | — |
| P1 | Storage and ingest: span attribution columns, trace index, dependency summary and rollups | P0 |
| P2 | Python SDK: summary before sampling, span stamping, slow-keep | P1 |
| P3 | Query API, plus the first UI piece: the shareable trace page | P1, P2 |
| P4 | Dependency numbers inside existing pages: Endpoint, Consumers, Apps, request log | P3 |
| P5 | The Traces view | P3 |
| P6 | Queries and Outbound tabs under Performance | P4 |
| P7 | TypeScript and Java SDK | P1 |
| P8 | OTLP attribution, traces with no request, jobs | P1, P2 |
| P9 | AI on the shared trace page: agent → tool → model tree | P3 |
| P10 | Alerts, retention, purge, docs | P4, P5, P6 |

P2 and P7 can run in parallel lanes after P1. P4, P5 and P9 can run in parallel after P3.

---

## P0: foundations

- [x] **P0.1 ADR** `docs/adr/0012-trace-first-observability.md`.
- [x] **P0.2 Canonical records** in `proto/`: the dependency summary on the request event and the span attribution fields. `RequestEvent.deps` (new `Dependency` message) and the attribution and `dep_*` fields of `SpanEvent` are in `proto/apilens/event/v1/event.proto` and regenerated; the row conversions in `internal/pipeline/events.go` do not fill them yet.
- [x] **P0.3 Golden normalisation table** `internal/ingest/testdata/deps_golden.json`, copied to `packages/sdk-python/tests/data/` with a test that the two files are identical. TS and Java copy it in P7.
- [x] **P0.4 Fixture traces** in `test/fixtures/traces/`. Six traces in ingest wire format with a README, posted to the real handlers by `internal/ingest/trace_fixtures_test.go`; the integration tests still seed their rows inline.
- [x] **P0.5 Cardinality budget**: 50 groups per request, fold above (decision 5).

## P1: storage and ingest

- [x] **P1.1 `00014_span_dependencies.sql`**: `root_method`, `root_path`, `consumer_id`, `consumer_group`, `attribution`, `dep_kind`, `dep_system`, `dep_target`, `dep_operation` on `api_spans`.
- [x] **P1.2 `00015_traces.sql`**: `api_traces` (AggregatingMergeTree, one row per trace and hour) and its MV. A late root span merges into the row.
- [x] **P1.3 `00016_request_dependencies.sql`**: `dep_*` array columns on `api_requests`; `api_deps_1m` and `api_deps_1h` by (project, app, env, method, path, kind, system, target, operation) through `ARRAY JOIN` views, with a t-digest of the time one request spent in the dependency.
- [x] **P1.4 Wire format**: optional `deps[]` on the request record and the attribution fields on the span record (`internal/ingest/legacy.go`). Documented in `apps/docs/ingest/request-schema.mdx`.
- [x] **P1.5 Normaliser** `internal/ingest/deps.go`, tested against the golden table.
- [x] **P1.6 Span normaliser**: the same mapping fills `dep_*` on SDK and OTLP spans, old and new semantic conventions.
- [x] **P1.7 Sink**: `internal/pipeline/rows.go` and `clickhouse.go`.
- [x] **P1.8 Retention and purge**: the arrays expire with their request; `api_traces` follows spans; purge covers `api_traces`, `api_deps_1m` and `api_deps_1h`. No new retention signals.
- [x] **P1.9 Quota**: a dependency summary rides on its request and counts 0 extra events. Document it next to the pricing plan's captured-request meter. Done: one paragraph under the What counts table in `docs/pricing/2026-12-01-pricing-and-billing-plan.md` says the summary is columns on the request record, counts 0 events on either meter, and spans are metered as before.
- [x] **P1.10 Integration test** `internal/pipeline/deps_integration_test.go`.

## P2: Python SDK

- [x] **P2.1 Aggregator** `apilens/client/deps.py`, fed by the HTTP and DB hooks before the sample decision, flushed onto the request record at request end.
- [x] **P2.2 Normaliser**, a port of the ingest one, on the shared golden test.
- [x] **P2.3 Span stamping**: child spans are always held to request end and stamped with endpoint and consumer.
- [x] **P2.4 Slow-keep** (`keep_slow_traces`). The request record stays unsampled (no headers or bodies); a request dropped by `sample_on_response` stays dropped. Threshold through the remote policy: not built.
- [x] **P2.5 LLM skip**: provider calls are not dependencies.
- [x] **P2.6 Kill-switch** `capture_dependencies` / `APILENS_CAPTURE_DEPENDENCIES`. Counting uses the span hooks, so `capture_spans=False` also turns the summary off (and `capture_db_spans=False` its database part).
- [x] **P2.7 Overhead test** with 2,000 calls in one request. Done: `packages/sdk-python/tests/test_deps_overhead.py` puts 2,000 mixed db/http calls in 36 and in 120 groups through the summary and through the real hooks in one request, and asserts exact totals, at most 50 groups and loose time bounds (measured 2 to 3 ms and about 21 ms).
- [x] **P2.8 Example app**: an N+1 endpoint and a slow outbound call in `examples/python-ai/`. Done in `examples/fastapi/` (there is no `examples/python-ai/`; the FastAPI app is the Python example): `GET /reports/orders` runs 26 SELECTs through SQLAlchemy on in-memory SQLite, and `GET /outbound/slow` calls the app's own `GET /slow`.

## P3: query API and the trace page

All in `internal/query/traces.go`, tested in `traces_integration_test.go`.

- [x] **P3.1 Traces list** `GET /api/v1/traces` over `api_traces`: app, environment, endpoint, consumer, outcome, minimum duration; latest or slowest first. One trace is still `GET /api/v1/traces/{trace_id}`.
- [x] **P3.2 Dependency reads** `GET /api/v1/dependencies` (project or one endpoint, from the rollups: calls, failures, time, calls per request, share of request time) and `GET /api/v1/dependencies/spans` (the stored example calls behind one dependency).
- [x] **P3.3 OpenAPI** regenerated. UI client types follow with the first UI piece.
- [x] **P3.4 UI: trace page** `/project/[project]/traces/[trace]`: waterfall, span detail side panel, header "Made by `POST /checkout` · consumer Acme" linking to the request. Reuses the drawer's existing waterfall code.
- [x] **P3.5 UI: "Open trace"** link from the request drawer to the trace page. *(offered separately)*

## P4: dependency numbers inside existing pages

Each task is offered on its own.

- [x] **P4.1 Endpoint time breakdown** (in the Explore/Performance surface for one endpoint; there is no Endpoint detail page any more): where the time goes (app code, DB, outbound HTTP, AI) as a stacked bar over time and a p95 share. AI share from `api_llm_1h` (T10). Built as the "Where the time goes" block at the top of the Traces view's Dependencies tab (`GET /api/v1/dependencies/timeseries`, `internal/query/dependency_detail.go`), for the project or the endpoint filter; the share is of summed response time, since the rollups cannot give a p95 share.
- [x] **P4.2 Endpoint top dependencies table**: operation, calls per request, total time share, error rate, each row linking to example traces. It is the Dependencies tab's table under an endpoint filter (failed calls as a count), each row opening its stored calls, which link to their traces; the endpoints table of an open dependency links into it.
- [x] **P4.3 N+1 hint**: flag an operation called more than 10 times per request on average. Built in the Dependencies tab of the Traces view, for the project and any endpoint filter.
- [x] **P4.4 Consumers**: DB and outbound time per request for each consumer. The Consumers page has sortable "DB time" and "Outbound time" columns (`GET /api/v1/consumers?deps=true`, `sort=db_ms|http_ms`), each the consumer's summed time of that kind divided by its requests that carry a dependency summary, exact from the `dep_*` arrays of `api_requests`, with a dash when no request carries one.
- [x] **P4.5 Request log**: optional columns for DB time and outbound time, and filters on them in Explore. The request list returns `db_ms` and `http_ms` per row (absent without a summary), Explore has the two columns off by default, and `db_ms` and `http_ms` take `gt`, `lt` and `between` filters that match only requests carrying a summary.
- [x] **P4.6 Apps overview**: dependency time share per app. Built as the Apps table of the Dependencies tab (`GET /api/v1/dependencies/apps`), shown only for a project with more than one app; the Apps overview page itself is unchanged.

## P5: the Traces view

- [x] **P5.1 Query**: the list exists (P3.1). Still to add: "contains kind / system / target" and keyset pagination. Built: `span_kind`, `dep_kind`, `dep_system`, `dep_target` (one stored span must match all) and a keyset `cursor` / `next_cursor` on `GET /traces`; the UI list still pages by offset.
- [x] **P5.2 Span search**: find traces containing a span that matches kind, target, operation and a duration range, from the `dep_*` columns. Built as `GET /traces/spans`: name, kind, `dep_*`, status and a minimum duration over stored spans in the window, at most 100 traces, answering `searched: "stored_spans"`; the UI searches by span name.
- [x] **P5.3 UI: Traces list** under Monitor in `apps/ui/src/lib/data.ts`, hidden until the project has spans. Uses the Explore filter bar and shared pagination. Built with its own sidebar filters; always shown, with an empty state before the project has spans.
- [x] **P5.4 UI: duration histogram** above the list, click-drag to filter. Built as `GET /traces/histogram` and a bar chart above the list labelled as stored traces only; a click on a bar sets `min` / `max`, click-drag across bars is not built.
- [x] **P5.5 Sampling honesty**: the list says "detailed traces are sampled at N %, failed and slow requests are always kept", with a link to the exact numbers on the endpoint page. Built as a note above the list, without the N % figure or the link.

## P6: Queries and Outbound tabs

- [x] **P6.1 Performance → Queries**: one row per DB operation with calls, average and p95 duration, total time, error rate, and the endpoints that run it. All from the rollups. Performance is a placeholder, so this is the Dependencies tab with Kind set to Database; it shows average and max, not p95, because the rollup keeps no per-call quantile.
- [x] **P6.2 Query detail**: the statement, a time chart, endpoints and consumers that trigger it, example traces. Built as the open dependency in the Dependencies tab: calls and time charts, endpoints (`GET /api/v1/dependencies/endpoints`) and consumers that call it, stored example calls; it names the operation, system and target, since the summary never holds statement text.
- [x] **P6.3 Performance → Outbound**: outbound hosts are listed in the Dependencies tab (Kind = Outbound HTTP) with an exact failure share; an open host also shows the status split of its stored calls (`GET /api/v1/dependencies/status-codes` over `api_spans`, `components/traces/outbound-status.tsx`), labelled as stored calls because the exact summary holds one error count and no status class. There is no shared `ErrorSplit` component, so none is used.
- [x] **P6.4 Host detail**: endpoints that call the host, failure share it causes per endpoint. Built as "Endpoints that call it" for an open outbound HTTP dependency, with the failure share per endpoint.

## P7: TypeScript and Java SDK

- [x] **P7.1 TS aggregator, normaliser and span stamping** (`src/deps.ts`) against the golden table, in the shared capture path all the framework middlewares use. DB counts come from pg, mysql2 and Prisma; Prisma has no database name.
- [x] **P7.2 TS slow-keep and kill-switches** (`keepSlowTraces`, `captureDependencies`).
- [x] **P7.3 Java aggregator, normaliser and span stamping** (`DepSummary.java`) for the Spring Boot auto-config, JDBC and `RestClient` / `WebClient`. Servlet async requests miss calls that finish after the filter exits.
- [x] **P7.4 Java slow-keep and kill-switches** (`keepSlowTraces`, `captureDependencies`).
- [x] **P7.5 Cross-SDK test**: the same fixture request produces the same summary from all three SDKs. `test/fixtures/traces/deps_request_fixture.json` (three cases, one folding 64 groups) has a byte-identical copy and a test in each SDK and is checked against ingest; the inputs the SDKs disagree on (half-thousandth rounding, non-ASCII whitespace, characters outside the BMP) are listed in the fixture README and kept out of it.

## P8: OTLP, traces with no request, jobs

- [x] **P8.1 Generalise the reconcile job** into trace attribution (T5). The LLM paths and their tests pass unchanged. Done: the `llm.reconcile` worker runs a second phase, `AttributeSpans` (`internal/llmreconcile/spans.go`), with its own lock, budget and metrics after the untouched LLM `Run`.
- [x] **P8.2 Attribute OTLP spans**: write `root_method`, `root_path`, `consumer_id` for spans linked through the span tree. Rows are replaced by version, never mutated. Done: spans stored without attribution are queued in `api_span_attribution` (ReplacingMergeTree, migration 00017) and the job writes a newer row with `request` or `none`, folded into `api_traces`; `api_spans` itself is never rewritten.
- [x] **P8.3 Summaries from OTLP**: for a request whose SDK sent no `deps[]`, derive the summary from its spans and mark it `estimated`. The UI labels estimated numbers. (Done: the job stores them in `api_request_deps_estimated`; `GET /requests/{id}` and the requests of `GET /traces/{trace_id}` answer `deps` with `estimated` and `truncated`, falling back to the estimate only when the request has no SDK summary, and the request drawer and trace page label it "Estimated from stored spans, a lower bound"; no aggregate reads the table.)
- [x] **P8.4 Jobs as roots**: `apilens.job("name")` and Celery task roots create `job` traces. They appear in Traces with attribution `job`, never in the request log. Done in the Python SDK (`apilens/client/jobs.py`): outside a request a job opens its own trace with a `job` root span and stamps the spans under it `attribution="job"`, `root_path` the job name; `api_traces.attribution` carries it.
- [x] **P8.5 Unattributed traces**: shown with the reason ("background job", "linked request was sampled out", "no request found"). (Done: the trace list and trace page say request, job (with its name) or unattributed, with a `kind` filter, and give the reasons the stored data holds: background job, no request found, not attributed yet; "linked request was sampled out" is not stored anywhere, so it is shown only as "detail sampled out" on a request trace with no stored span.)
- [x] **P8.6 Multi-service traces**: the trace page groups spans by service. Reuses `apps/ui/src/lib/service-map.ts`. (Done: a per-service table of spans, failed spans and own time, and each service's colour on its waterfall rows through an opt-in `serviceFills` prop of the shared `Timeline`; `service-map.ts` needs a request and did not fit, so the summary is `serviceSummary` in `lib/traces.ts`.)

## P9: AI on the shared trace page

- [x] **P9.1 Agent tree**: agent → tool → model call nested in the waterfall, from the `apilens.ai.*` span attributes already stored. Built on the trace page only (opt-in `agentTree`): agent, tool and generation spans are labelled and nest by their span parent; LLM calls without a stored span are grouped by agent name in time order, and the page says so, because the call row has no parent call.
- [x] **P9.2 LLM calls on the trace page**: `GET /traces/{trace_id}` returns the trace's LLM calls (never sampled, at most 600) and the waterfall shows each with model, tokens and cost, as the request drawer does. They do not link to the AI call detail yet.
- [x] **P9.3 AI call detail and Sessions** link to the shared trace page (Open trace). A session step keeps its short list of tool span names.
- [x] **P9.4 Traces filter "has AI"**, and the AI view links to Traces filtered the same way. Built: `has_ai` on `GET /traces` and the histogram reads `api_llm_calls` over the same time bounds, with an "AI call" sidebar filter and a link from the AI Calls table.

## P10: alerts, retention, docs

- [x] **P10.1 Alert metrics** in `internal/alerts/metrics.go`: dependency p95, dependency error rate, DB time per request, per endpoint or project. Done: `dependency_p95` (p95 of the time one request spends in one dependency, not per call), `dependency_error_rate` and `db_time_per_request` (database time over every request of the window) read `api_deps_1m`, or the summary on the request rows with a consumer or group filter, and have no data, never 0, without a summary.
- [x] **P10.2 Retention settings UI** for the new signals. Spans stay on their existing 90 d signal. No new signal was needed: `api_span_attribution` follows the Spans period and `api_request_deps_estimated` follows the Requests period (`internal/retention`), a test fails when a table with a TTL has no signal, and the Covers text shown in Project settings names what each period now includes.
- [x] **P10.3 Storage check**: measure bytes per request added by `deps[]` and the new span columns on the fixture load, and record it in the ADR. Measured with `test/fixtures/traces/storage_integration_test.go`: about 10 B compressed per dependency group per request and 1.2 B per span, with the load and its limits in the ADR's Storage section.
- [x] **P10.4 Docs** in `apps/docs`: Traces, Queries, Outbound, the sampling explanation, the three SDK references, the data-privacy page (SQL obfuscation, what a summary contains). Done for the product side: `apps/docs/dashboard/traces.mdx` (Traces tab, Dependencies tab, trace page; there are no Queries or Outbound tabs to document) and a Dependency summary section in the data-privacy page; the TypeScript and Java SDK reference pages are handled separately.
- [x] **P10.5 Changelogs and SDK releases** for Python, TS and Java. Each SDK's `CHANGELOG.md` has an Unreleased entry (Python's file is new); no release is cut: versions, tags and publishing are untouched.
