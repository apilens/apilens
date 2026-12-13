# 0011 — LLM call observability: never-sampled call rows, priced at query time

**Status.** Withdrawn (2026-12-09). The AI module (LLM-call ingest, storage, pricing, the AI view, alerts and SDK capture) was removed from the codebase so AI can be redesigned from scratch. This record is kept as history; nothing below describes current behaviour.

**Context.** More endpoints call an LLM, and for those endpoints the slowest and most expensive work is a call to OpenAI, Anthropic, Gemini or Bedrock. APILens can show that `POST /summarize` takes 8 s, but not why or what it cost. LLM-ops tools (Langfuse, LangSmith, Helicone, Arize) are organised around prompts and sessions. None of them is organised around the API's endpoints and consumers. The design is in `docs/superpowers/specs/2026-12-01-ai-call-observability-design.md` (D1–D10) and the plan in `docs/superpowers/plans/2026-12-01-ai-call-observability.md`. This ADR records the architecture of the data plane.

**Decision.**
- **An LLM call is its own record, not a span and not a request.**
  - It arrives on `POST /v1/llm-calls` and is stored in ClickHouse `api_llm_calls`.
  - Request counts, error rates and the request rollups never see it.
  - In the trace waterfall it stays a span as well; the call row and the span share `trace_id` and `span_id`.
- **Never sampled.** The SDKs send every call row whatever the request sample rate, as with the base request row (M3: sampling never drops metrics). Only prompt and completion content, which comes later and is opt-in, follows the sample decision.
- **Attribution is stamped by the SDK.**
  - The SDK sets method, path template and consumer on the call when the request ends, so a consumer set after the call still counts.
  - Calls outside a request carry `job_name` (attribution `job`), or `attribution = none`.
  - Calls that arrive without attribution from OTLP frameworks are reconciled later (plan P7).
- **Token buckets never overlap.**
  - The buckets are `input` (uncached), `cache_read`, `cache_write_5m`, `cache_write_1h`, `output` (excluding reasoning), `reasoning`, `audio_in`, `audio_out`, `image_in`, plus `units`/`unit_kind` for per-image, per-second and per-search billing.
  - The SDKs normalise each provider's usage into these buckets, because providers disagree: OpenAI's `prompt_tokens` includes cached tokens, Anthropic's `input_tokens` does not.
- **Cost is not stored.**
  - The rollups (`api_llm_1m`, `api_llm_1h`, `api_llm_consumer_1h`) sum the buckets grouped by everything the price depends on: provider, model, operation, `pricing_tier` (context-length tier, set at ingest from the input size), `service_tier` (batch/flex/priority) and `unit_kind`.
  - The query layer multiplies each group's buckets by one price from the catalog. A price added or corrected later reprices history.
  - A cost a gateway reported (`provider_cost_usd`: OpenRouter, LiteLLM proxy) is kept per row in nano-USD. `cost_source` keeps those rows in their own rollup groups, so they are never priced twice.
- **Unknown cost is NULL, not 0.**
  - A model the catalog does not know, or a bucket in use without a price, makes that group's cost unknown. The UI shows "—" and counts the unpriced calls; it never shows a partial price as the full one.
  - Money is integer nano-USD.
- **The price catalog is vendored, not fetched.**
  - `internal/llmprice/catalog.json` is converted from LiteLLM's MIT-licensed `model_prices_and_context_window.json` by `go run ./internal/llmprice/sync`, refreshed by a dated PR, and embedded.
  - A self-hosted install prices calls offline.
  - Org-level overrides (negotiated discounts, custom or self-hosted models) are plan P9.
  - The catalog holds current prices only. A price change is applied to history when the catalog PR lands. Effective-dated prices arrive with the overrides.
- **Dedupe on the provider's response id.**
  - One call may be seen by our client patch, a customer's OpenInference/OpenLLMetry instrumentor and LiteLLM callbacks. The edge stores the first report of a `response_id` and drops repeats within about 10 minutes. A dropped repeat still counts as accepted, because the call is stored.
  - Keys are a 16-byte digest of project and id, reserved at check time and released if the write fails, so a retried batch is not dropped. Each generation holds at most 500k keys, and 100k per project, so one project cannot flush the others' window.
  - It is per ingest process and best effort: a repeat landing on another replica is stored twice.
- **Framework spans become calls at ingest, then wait to be linked** (plan P7).
  - Before span attributes are flattened, ingest (`internal/ingest/genai.go`) maps GenAI spans of the OTel `gen_ai.*`, OpenInference, OpenLLMetry, Vercel AI SDK and Spring AI conventions to call rows (capture layer `otel`). Only leaf generation spans count tokens; agent, tool and chain spans are structure, kept as `apilens.ai.*` attributes on the stored span.
  - Those rows land in `api_llm_calls_pending` (a ReplacingMergeTree: the job marks rows with newer versions, never with mutations). A 60 s River job (`internal/llmreconcile`, one runner at a time through a transaction-scoped Postgres advisory lock, safe behind PgBouncer in transaction mode, never retried) links each to the request it proves it belongs to (the nearest request above it in the span tree, or a request of the same app that was running when the call started), fills `root_endpoint` from the span tree, and moves it to `api_llm_calls` once, a minute after the request ended. After 10 minutes without a proven request it moves with attribution `none` and no consumer. Infrastructure failures (timeouts, TOO_MANY_PARTS, network) end the run and count nothing against the calls; other failures are bisected down to single calls, and only a call that fails on its own while other writes succeed counts an attempt. After 3 it moves as `none` without its trace, or, failing that, is kept in `api_llm_calls_dead` with its error. Projects are served round-robin from per-project cursors within a run budget; calls older than 6 days move whatever happens.
  - A call already stored (same span, same response id, or a call the SDK captured with the same model in the same trace within 50 ms) is dropped instead, so the SDK's own report and an instrumentor's are one row. Two framework spans are never merged by time, so parallel calls stay separate.
- **Retention signals** `llm_calls` (90 d), `llm_rollups_1m` (30 d), `llm_rollups_1h` (400 d) and `llm_consumer_rollups_1h` (400 d), configured and applied like the others. Project purge deletes all four tables and `api_llm_calls_pending` (fixed 7-day safety TTL, signal `llm_calls_pending`).
- **Content is opt-in and stored apart (plan P8).**
  - Prompt and reply content rides on the call record as an optional `content` member, sent only when an SDK turns content capture on (off by default) and the request was sampled in. The SDKs redact it (emails, API keys, the body-field rules), replace base64 media with `[image 412 KB sha256:…]` markers and cap it at 64 KB per text and 256 KB per call.
  - The edge stores it only when the project and its organization allow it (`store_llm_content` on both, read with the API key), redacts and caps it again, and writes it best effort: a content write that fails never costs the call.
  - Messages are stored once per project by sha256 (`api_llm_content_blobs`), mapped to calls by `api_llm_content`; both follow the `llm_content` retention signal (14 d). Project purge deletes both.
  - Reading content needs `ai.content.read` (`project#read_ai_content`: project admins, org owners and admins); read keys never read it, and the query API says `hidden` instead.
  - Turning a switch off deletes the content already stored: one purge job for the project (or every project of the organization, deleted ones too), enqueued from any role in the switch's transaction and run by the role that runs purges, and a second one after the key cache TTL, the edge's write timeout and the flush interval. Meanwhile the read path is authoritative: with storing off, content reads say `off` and show nothing, whatever is still stored. The edge's writer re-checks the switch when it writes (cached 10 s), and its recently-written cache is keyed by the project's switch-off epoch, so messages a purge deleted are written again once storing is back on. Turning it on stores only what arrives afterwards.
  - The edge writes content after answering, through a queue bounded in bytes (a full queue drops content, counted); the calls are never delayed or retried for it.
  - Prompt and completion attributes and GenAI message events sent over OTLP or `/v1/traces` are dropped from spans and logs at ingest, whatever the switches: content is stored only through this channel. A span any GenAI convention classifies (its kind read from the raw attributes, before the attribute cap) keeps only an allowlist of attributes, no status message, and exceptions reduced to their type, also in the exception logs derived from it; every derived exception log and every log body (OTLP and `/v1/logs`) has emails and keys redacted, and GenAI instrumentation log records are not stored.
  - Body fields are masked in content at any depth, a matching field's object or array whole, in the edge and the three SDKs alike; JSON nested deeper than a parser allows (Go 10,000 levels, Jackson and Python about 1,000, a JS engine's stack) is not JSON to it and gets the escape-aware scan of its raw text instead.
  - A duplicate report of a call is dropped with its content, even when the stored report carried none: its identity is another layer's, so the content cannot be mapped to the stored call. When a framework span of the call arrived first, the edge keeps the identity its call is stored under with the span's reservation: the SDK's record is then not stored as a second call, and its prompt and reply are stored under that identity, so the call is counted once and keeps its content. Best effort, like the dedupe: on another replica or after a restart the SDK record is stored and the reconcile job drops the span's pending twin. The delayed purge after a switch-off spares a project whose storing is back on by then.

**Limits accepted for now.**
- `pricing_tier` is decided at ingest from the call's input size, and the rollups do not keep that size. A context tier added to the catalog later reprices only new calls; older long-context calls of that model stay at the base rate. Rates still reprice history; tier membership does not.
- The rollup keys include `path`, `job_name` and `model` as sent. An integration that sends raw URLs as `path` gets one rollup row per URL, as `api_requests_1h` does today. The SDKs send templates.
- Calls older than 7 days are refused, so late rows cannot land in old partitions or backfill spend.

**Consequences.**
- Every SDK needs LLM client instrumentation (plan P2 and P6) before any data appears. Until then the endpoint serves hand-built integrations and the docs.
- The rollup keys are wide; the cardinality is bounded by the models in use, not by calls.
- Cost in a chart is a query-time join against an in-process catalog. It is cheap because the rollups are already grouped by the price key.
