# AI call observability: implementation plan

**Goal:** For every LLM call our users' APIs make, show tokens, cost and latency per endpoint,
per consumer and per app, with links both ways between a request and its AI calls.

**Spec:** `docs/superpowers/specs/2026-12-01-ai-call-observability-design.md`. Decisions D1–D10
and edge cases A1–E3 are referenced by id below.

**Tech stack:** Go (ingest, query, ClickHouse, Postgres control plane), the Python, TS and Java
SDKs, and Next.js `apps/ui`.

## Global constraints

- Tests never call a real LLM provider. Every SDK test runs against recorded provider responses
  (JSON and SSE fixtures in `test/fixtures/llm/<provider>/`) served by a local fake server.
- Gates: `go test`, `vitest`, `tsc`, `biome`, pytest, JUnit, plus screenshots for UI work. No
  Playwright e2e specs.
- UI is built one component at a time. Each UI task below is offered on its own, and the next
  one is picked by the user. There are no affordances for parts not built yet.
- LLM rows are never sampled (D3). Unknown cost is NULL (D6). Instrumentation never breaks the
  user's call (A19).
- Existing request counts, error rates and rollups must not change. LLM calls are never request
  rows (D1).

## Phase overview

| Phase | Outcome | Depends on |
|---|---|---|
| P0 | Decisions frozen, fixtures recorded, ADR merged | — |
| P1 | Ingest and storage for `llm_call` rows, rollups, price catalog | P0 |
| P2 | Python SDK captures OpenAI, Anthropic, Gemini, Bedrock, LiteLLM, plus raw-HTTP fallback | P1 |
| P3 | Query API, plus the first UI piece: AI chips in the request Timeline (API → AI) | P1, P2 |
| P4 | AI numbers inside existing pages: Endpoint, Consumers, Apps, request log | P3 |
| P5 | The AI view: overview, models, calls, call detail (AI → API), sidebar gating | P3 |
| P6 | TypeScript and Java SDK capture | P1 |
| P7 | Framework spans over OTLP, reconcile/attribution, dedupe, OTel bridges | P1, P2 |
| P8 | Opt-in content capture, conversations, permissions, retention | P5, P7 |
| P9 | Pricing admin, budgets and alerts, docs | P4, P5 |

P2 and P6 can run in parallel lanes after P1, and so can P4 and P5 after P3.

---

## P0: foundations

- [ ] **P0.1 ADR** `docs/adr/0010-ai-call-observability.md`: D1–D10, why not a full LLM-ops product, and the GenAI semconv version we pin.
- [ ] **P0.2 Canonical record**: define `LlmCall` in `proto/` (buf). Fields: ids (trace, span, parent, response_id), project/app/env, attribution (kind, method, path, consumer_id/name/group, job_name, root_endpoint), provider, request_model, response_model, operation, token buckets (D5), units and unit_kind, provider_cost_nusd, status, error_type, finish_reason, attempt, streaming, ttft_ms, duration_ms, after_response, usage_estimated, service_tier, inference_geo, agent_name, tool_calls[], conversation_id, capture_layer (L1/L2/L3), sdk + version.
- [ ] **P0.3 Fixture corpus**: recorded responses for each provider: plain, streaming with usage, streaming without usage, aborted stream, cached input (all three cache kinds), reasoning, tool calls, `n>1`, 429, 5xx mid-stream, content filter, embeddings, Azure deployment, OpenRouter cost, LiteLLM proxy header, Bedrock converse and invoke_model (four families), Gemini with thoughts. Source them from documented examples. No live calls (constraint).
- [ ] **P0.4 Golden normalisation table**: one table (fixture → expected buckets) shared by the Go, Python, TS and Java tests, so the four implementations cannot drift (A8, A7).
- [ ] **P0.5 Price catalog licence and shape**: vendor LiteLLM's map (MIT) into `internal/llmprice/catalog.json`, with a converter to our shape: `(provider, model, operation, tier, service_tier, geo) → per-bucket price`, `effective_from`, aliases.

## P1: ingest and storage

- [ ] **P1.1 Wire endpoint** `POST /v1/llm-calls` in `internal/ingest/edge.go`, with the struct in `legacy.go`, limits in `normalize.go`, and quota counting at 1 event per row (D7 in spec §D).
- [ ] **P1.2 Normaliser** `internal/ingest/llm.go`: validate buckets (non-negative; total plausibility), clamp strings, and compute `pricing_tier` from the catalog's tier rules (C3). Unit-tested against the golden table.
- [ ] **P1.3 Dedupe** on `(project, response_id)` with a 10-minute LRU per ingest process, plus the fallback key (A16, D7).
- [ ] **P1.4 ClickHouse migration `00007_llm_calls.sql`**: `api_llm_calls` (MergeTree, ORDER BY project, app, hour, env, path, method, ts), `api_llm_calls_pending`, and TTL from the retention signal.
- [ ] **P1.5 Rollups**: `api_llm_1m` and `api_llm_1h`, grouped by (project, app, env, method, path, provider, model, operation, pricing_tier, service_tier, attribution_kind), plus `api_llm_consumer_1h` grouped by consumer. Token sums per bucket, call count, error count, a tdigest of duration and ttft, and the sum of provider-reported cost.
- [ ] **P1.6 Sink**: `internal/pipeline/rows.go` and `clickhouse.go` gain the LLM row, and `events.go` gains the protobuf event for the Kafka sink.
- [ ] **P1.7 Price storage**: Postgres migration `00048_llm_prices.sql` with `llm_prices` (catalog, versioned) and `llm_price_overrides` (org, matcher, percent or absolute price, effective_from). A loader seeds from `catalog.json` on `apilens migrate`.
- [ ] **P1.8 Price dictionary**: a ClickHouse dictionary sourced from Postgres (range-hashed on `effective_from`), with org overrides applied ahead of the catalog. Test: a price inserted later reprices the old rollups (C1, C2).
- [ ] **P1.9 Retention signals** `llm_calls`, `llm_rollups_1h` in `internal/retention` and `config/retention.go` (spec §D6).
- [ ] **P1.10 Per-request cap and overflow row** enforced at ingest as a backstop to the SDK cap (spec §D1).
- [ ] **P1.11 Integration test**: insert fixture rows, read the rollups, and assert that per-endpoint tokens and cost match a hand computation, including a NULL-priced model.

## P2: Python SDK (largest AI ecosystem, so first)

- [ ] **P2.1 Core** `apilens/client/llm/`: `LlmCallRecord`, a per-request buffer in the request contextvar, stamp at request end (D4, B2), cap 500 plus overflow (spec §D1), never-sampled send path (D3), and a failure wrapper (A19).
- [ ] **P2.2 Normaliser** for the buckets, shared golden test (P0.4).
- [ ] **P2.3 `openai`**: sync, async, streaming and Responses API. Covers retries (A4), aborted or unconsumed streams (A2, A3), the opt-in `inject_stream_usage` with tokenizer estimate (A1), Azure (A12), and `base_url` provider detection (A14).
- [ ] **P2.4 `anthropic`**: messages, streaming, cache buckets, thinking (A7, A8), server tools as units (A10).
- [ ] **P2.5 `google-genai`**: thoughts and cached content tokens.
- [ ] **P2.6 `boto3` bedrock-runtime**: converse and invoke_model family parsers plus the header fallback (A20).
- [ ] **P2.7 `mistralai`, `litellm`**: LiteLLM's response cost is used as the provider-reported cost (A15).
- [ ] **P2.8 L2 raw HTTP**: in `client/spans.py`, a known-host table plus `apilens.configure(llm_hosts=[…])`. Parse the JSON body or the SSE tail. Skip when an L1 flag is set on the call (D7).
- [ ] **P2.9 Context propagation**: patch `concurrent.futures` so `submit` copies contextvars (B3), and add a Celery header plus baggage propagator (B4).
- [ ] **P2.10 Background jobs**: a `with apilens.job("nightly_digest"):` context and auto-naming for Celery tasks (B1). `after_response` for FastAPI/Starlette background tasks (B6).
- [ ] **P2.11 Conversation**: `apilens.set_conversation(id)`, and read `gen_ai.conversation.id` when frameworks set it (B10).
- [ ] **P2.12 Version gating**: feature detection per client version, with an unknown shape falling back to L2 and one warning (A18). Fault-injection test for every hook (A19).
- [ ] **P2.13 Example app** `examples/python-ai/` (FastAPI) running against the fake provider server, for screenshots and docs.

## P3: query API and the first UI piece (API → AI)

- [ ] **P3.1 Query handlers** in `internal/query/llm_*.go`: `GET /api/v1/requests/{id}` gains `ai_calls[]` (by trace_id plus span ids). Add `GET /api/v1/ai/calls/{id}`, `GET /api/v1/ai/calls` (filters: endpoint, consumer, app, model, provider, status, attribution), and `GET /api/v1/ai/summary`. Cost is computed through the dictionary (D5). Update the OpenAPI spec `api/openapi/apilens.v1.json`.
- [ ] **P3.2 Latency maths**: interval union for AI time (E1), with after-response calls excluded (E3). Unit tests with overlapping intervals.
- [ ] **P3.3 UI data layer**: types in `apps/ui/src/lib/request-detail.ts` and fetchers in `lib/identity.ts`, with vitest for the formatting (nano-USD to "$0.012", NULL to "—", estimated marker).
- [ ] **P3.4 UI component, the Timeline AI chip** (`components/explore/request-panel.tsx`, `lib/explore-detail.ts`): model, in→out tokens, cost, ttft. The chip links to the call detail route once P5.4 exists; before that it expands inline. Screenshots in light and dark. *(User picks this as the first UI piece.)*
- [ ] **P3.5 Sampled-out note** in the drawer (B11).

## P4: AI inside existing pages (one component per task, user picks order)

- [ ] **P4.1 Endpoint detail tiles**: AI cost per request and per AI request (C7), tokens per request, AI share of latency, TTFT. "View AI calls →" goes to `/project/x/ai?endpoint=…`. Backend: an endpoint filter on `ai/summary` that reuses `_project_endpoint_filters` semantics.
- [ ] **P4.2 Endpoint detail chart**: AI cost over time stacked by model.
- [ ] **P4.3 Consumers**: a spend column plus a spend share in the consumer drawer, with "Unidentified" kept (B8).
- [ ] **P4.4 Apps overview**: an AI spend column (extends `internal/query/app_traffic.go`).
- [ ] **P4.5 Request log**: an "AI $x" cell on rows that made calls, plus an Explore filter "made AI calls".
- [ ] **P4.6 Background-job pseudo-endpoints** appear in endpoint lists only where AI data exists, labelled "Background · name" (B1).

## P5: the AI view

- [ ] **P5.1 Sidebar entry**: add `{ slug: "ai", label: "AI", section: "Monitor" }` to `VIEWS` in `apps/ui/src/lib/data.ts`, an icon in `nav-icons.tsx`, and the first **data gate** in the sidebar (hidden until the project has any LLM row: a cheap `ai/summary?exists`) (spec §D8). The gate lives in `nav-sections.ts` so other views can use it later.
- [ ] **P5.2 Overview**: spend, tokens, calls, error rate, p95 and TTFT. Top endpoints, consumers and models by spend, with the "N calls still being linked" note (D8) and the unpriced-models note (D6).
- [ ] **P5.3 Calls list**: filter bar (endpoint, consumer, app, model, provider, status, attribution, estimated) using the existing FilterBar pattern. URL-driven, so links from P4 land filtered.
- [ ] **P5.4 Call detail**: the header "Made by `POST /summarize` · consumer Acme · 14:02:11" opens the request drawer (AI → API). Also token buckets, cost breakdown with source (computed, provider-reported or override), retries, tool calls, and the unattributed explanation.
- [ ] **P5.5 Models tab**: per model, spend, tokens, latency and error rate. A model expands to the endpoints that use it, which link to Endpoint detail.
- [ ] **P5.6 Tools and agents tab**: needs L3 (P7), so offered only after P7 lands.

## P6: TypeScript and Java SDKs

- [ ] **P6.1 TS core** `packages/sdk-typescript/src/llm/`: the same buffer, stamping, cap, never-sampled send and fault wrapper, on `AsyncLocalStorage`. Shared golden test.
- [ ] **P6.2 TS `openai`**: chat, responses and streaming, including the tee'd stream for usage without changing the user's iterator (A1–A3).
- [ ] **P6.3 TS `@anthropic-ai/sdk`, `@google/genai`, `@aws-sdk/client-bedrock-runtime`.**
- [ ] **P6.4 TS L2**: a known-host parser inside the existing `fetch`/undici `diagnostics_channel` hook and the `http` patch.
- [ ] **P6.5 TS job propagation**: BullMQ job data carries traceparent plus baggage (B4), and `apilens.job()`.
- [ ] **P6.6 Java core**: on `TraceContext` ThreadLocal and Reactor context, with an `ApiLensExecutors.wrap()` plus Spring `TaskDecorator` auto-config (B3).
- [ ] **P6.7 Java `openai-java`, `anthropic-java`**: interceptors or wrappers.
- [ ] **P6.8 Java Spring AI**: an `ObservationHandler` that reads `gen_ai.*` from Spring AI's observations. **LangChain4j**: a `ChatModelListener` auto-registered by Spring Boot auto-config.
- [ ] **P6.9 Java L2**: the known-host parser in the RestClient, WebClient and HttpClient interceptors. Add an OkHttp interceptor (missing today) because many Java LLM clients use it.

## P7: frameworks over OTLP, attribution and reconcile

- [ ] **P7.1 OTLP GenAI normaliser** in `internal/ingest/otlp.go`: before generic attribute flattening, recognise generation spans and map `gen_ai.*`, OpenInference `llm.*`, OpenLLMetry legacy keys, Vercel `ai.usage.*` and Spring AI attributes to `LlmCall`. Table-driven tests per convention (D2, D7, spec §D2).
- [ ] **P7.2 Leaf-only token rule**: agent, chain and workflow spans become structure, and only leaf generation spans carry tokens (A17). A test with a LangGraph-style tree that has rolled-up usage on its parent.
- [ ] **P7.3 Pending table and reconcile job** (D8): a 60 s job in the background-jobs framework (ADR 0008). It joins pending rows to `api_requests` on trace_id, moves matches with attribution, and times out after 10 min to `attribution = 'none'`. It also fills `root_endpoint` (B7). Integration test: span before request, span after request, never a request.
- [ ] **P7.4 Cross-layer dedupe test**: the same call via L1, an OpenInference instrumentor and LiteLLM callbacks produces one row (A16).
- [ ] **P7.5 OTel bridge for TS and Java** (Python has `client/otel.py`): in-process `SpanProcessor`/exporter, so framework spans get attribution with no extra ingest hop.
- [ ] **P7.6 Framework recipes** checked against the fake provider: Pydantic AI, OpenAI Agents SDK (`add_trace_processor`), LangChain/LangGraph, LlamaIndex, CrewAI, Vercel AI SDK v7 and legacy, Mastra, Spring AI, LangChain4j. Each recipe becomes a docs page in P9.
- [ ] **P7.7 Unlock P5.6**, Tools and agents.

## P8: content, conversations, access

- [x] **P8.1 Content table** `api_llm_content` (sha256-keyed blobs plus a call→blob mapping), with its own TTL signal `llm_content` defaulting to 14 d (D9).
- [x] **P8.2 SDK content capture**: opt-in per environment, redactors applied to messages, size caps and base64 stripping (A21), and it follows the sample decision.
- [x] **P8.3 Org "never store content" switch** in Postgres, enforced at ingest (spec §D3). Also controlled from Project settings.
- [x] **P8.4 Permission** `ai.content.read` in `authz/` (OPA), Admin and Owner by default. The query layer omits content without it, and the UI shows "hidden by permission" (spec §D4).
- [x] **P8.5 `piiaudit`** scans the content table (spec §D5).
- [x] **P8.6 UI: messages in call detail**, rendered as a chat transcript (system, user, assistant, tool) with redaction markers.
- [x] **P8.7 UI: Conversations tab**: calls grouped by conversation id across requests, each request linked (B10). Served by the Sessions tab (P5.6): a conversation session's turns are its requests, each with "Open request", and each step's transcript under it; no second tab.

## P9: pricing admin, alerts, docs

- [ ] **P9.1 Pricing settings** (Project settings, then AI pricing): catalog search, overrides (percent or absolute, effective_from), custom and self-hosted models (C5, C6), and "set price" from the unknown-price badge (C1).
- [ ] **P9.2 Catalog refresh tooling**: `tools/llmprice-sync` produces a dated PR from LiteLLM's map, with a diff summary of changed prices.
- [ ] **P9.3 Alerts**: spend per endpoint or consumer over a budget, "AI calls per request > N" for runaway loops (spec §D1), AI error rate, and TTFT p95, all on the existing alerts engine.
- [ ] **P9.4 Docs** (`apps/docs`): an overview, one page per provider and per framework recipe (P7.6), a privacy page (what we store and how to turn it off), and a pricing accuracy page (list price, overrides, estimated marker).
- [ ] **P9.5 Demo data**: the example apps feed a demo project, so the AI view can be shown without real keys.

## Self-review checklist (per PR)

- Request counts, error rates and existing rollups are unchanged (D1).
- No path drops an LLM row because of sampling (D3).
- Unknown cost renders "—", never "$0.00" (D6).
- No test talks to a real provider.
- Every new hook has a fault-injection test (A19).
- UI PRs include light and dark screenshots.
