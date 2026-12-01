# AI call observability: design

**Status:** proposed, 2026-12-01
**Plan:** `docs/superpowers/plans/2026-12-01-ai-call-observability.md`

## Why

More of our users' endpoints now call an LLM. For those endpoints the slowest and most
expensive work happens inside the endpoint, in a call to OpenAI, Anthropic, Gemini or Bedrock.
APILens shows `POST /summarize` taking 8 s, but it cannot say why it was slow or what it cost.

We will not become a prompt-engineering tool. Langfuse, LangSmith, Helicone, Arize, Datadog
and PostHog own evals, prompt management, playgrounds and datasets. Our angle is the one they
are not organised around: **AI cost and latency per endpoint, per consumer and per app**, which
is API unit economics:

> `POST /summarize` costs $0.041 per request. Consumer Acme spends 62 % of the token budget.
> 81 % of p95 latency is waiting on `claude-sonnet-5-5`.

## Decisions

**D1. One new sidebar view, plus AI data inside the existing pages.** Sentry, Datadog, New Relic,
PostHog and Grafana all ship a dedicated AI area. None of them mixes LLM calls into the
inbound request list. A new **AI** view goes under Monitor, and AI cost, tokens and latency
also show up on the pages users already open (Endpoint detail, Consumers, Apps, the request
drawer). An LLM call is an outbound dependency, like a DB query, so it is never a row in the
request log and never changes request counts or error rates.

**D2. The internal model is the OpenTelemetry GenAI convention (`gen_ai.*`).** The spec is
still "Development" with no stable release, but it is the only vendor-neutral one, and Pydantic
AI, Vercel AI SDK v7 (`@ai-sdk/otel`), Spring AI and OpenLLMetry emit it. We pin to one version
of it and map everything else onto it at ingest (D7).

**D3. An LLM call is its own record, `llm_call`, and it is never sampled.** Same rule as M3:
"sampling never drops metrics". The SDK already always sends a base request row and drops
only spans and bodies when sampled out. LLM calls follow the base row: the token and cost row
always ships, and only the prompt/completion content follows the sample decision. Without
this, cost per endpoint would be wrong by the sample rate.

**D4. Endpoint and consumer are stamped onto the LLM call by the SDK, at request end.** The
SDK knows the request's path template and consumer in-process. It holds the request's LLM
calls in the request context and stamps them when the request finishes, so a `set_consumer()`
called after the LLM call still attributes correctly. Calls that arrive without attribution
(OTLP from frameworks, background workers) go through the reconcile step (D8).

**D5. Tokens are stored in non-overlapping buckets, and cost is computed at query time.**
Buckets: `input` (uncached), `cache_read`, `cache_write_5m`, `cache_write_1h`, `output`
(excluding reasoning), `reasoning`, `audio_in`, `audio_out`, `image_in`, plus `units`
(images, seconds, searches) for non-token billing. Providers disagree on totals: OpenAI's
`prompt_tokens` includes cached tokens, Anthropic's `input_tokens` excludes them, and Gemini
reports thinking tokens separately. The SDK normalises to the buckets.

The rollups store token sums per `(model, pricing_tier, service_tier)`, and cost =
Σ bucket × price, computed in the query layer from the embedded catalog (ADR 0011). Effective-dated
prices arrive with the org overrides in P9. Two things come
from this. A missing price added later fixes history, and a negotiated discount can be applied
back to a date. A provider-reported cost (OpenRouter `usage.cost`, LiteLLM proxy
`x-litellm-response-cost`) is stored on the row and wins over the computed one.

**D6. Money is integer nano-USD, and an unknown cost is `NULL`, not 0.** This matches the M7 rule
that null ≠ 0. An unpriced model shows "—" with "price unknown", never "$0.00". Totals say
"$1,240 + 3 unpriced models".

**D7. Frameworks are handled in three capture layers, each with its own dedupe key.**

| Layer | What | Catches |
|---|---|---|
| L1 provider client | Our SDKs patch the official provider clients | Every framework built on them: LangChain, LlamaIndex, CrewAI (via LiteLLM), OpenAI Agents SDK, Pydantic AI, AutoGen, Semantic Kernel |
| L2 raw HTTP | The existing outbound-HTTP span sees a known LLM host and parses `usage` from the response body or the SSE tail | Any client we do not patch: hand-rolled `fetch`, Go/Rust services, unknown SDKs, OpenAI-compatible servers |
| L3 framework spans | OTLP `gen_ai.*`, OpenInference (`llm.token_count.*`, `openinference.span.kind`), OpenLLMetry (`gen_ai.usage.prompt_tokens`, `llm.usage.*`), Vercel legacy `ai.usage.*`, Spring AI / Micrometer | Agent, tool and chain structure (which agent, which tool, which step) |

Rules:
- L1 marks the request context so L2 skips the same HTTP call.
- Across layers, the dedupe key is the provider's response id (`chatcmpl-…`, `msg_…`,
  `resp_…`), stored as `response_id`. If no id exists, the key is
  `(trace_id, parent_span_id, model, start ± 50 ms)`.
- **Tokens count only on leaf generation operations** (`chat`, `text_completion`,
  `generate_content`, `embeddings`). Agent, chain and workflow spans often carry rolled-up usage.
  Counting it would double the cost, so it is stored as structure only.

**D8. Unattributed calls wait in a pending table, then go to the main table exactly once.** OTLP
spans never create request rows today, and a framework span may arrive before its request row.
These rows land in `api_llm_calls_pending`. A reconcile job runs every 60 s and joins pending rows
on `trace_id` to `api_requests`. Rows that match go to `api_llm_calls` with endpoint and
consumer filled in. Rows still unmatched after 10 min go there as `attribution = 'none'`.

The main table is append-once, so its rollup MVs never double-count. The UI says
"N calls still being linked" while rows are pending.

**D9. Prompt and completion content is off by default.** It is the most sensitive data in the
stack. It is opt-in per environment, redacted by the existing SDK redactors, and stored in its own
table with its own retention (default 14 d) and its own permission. An org-level "never store
content" switch drops it at ingest even if an SDK sends it. Content is stored by sha256, so
a system prompt repeated on 10 000 calls is stored once.

**D10. Prices come from a vendored copy of LiteLLM's `model_prices_and_context_window.json`.**
It is MIT-licensed, the broadest catalog, and already reused by Portkey, Phoenix and others.
The copy is refreshed by a dated PR, not fetched at runtime, so self-hosted installs work offline.
Org overrides (discount %, custom model, self-hosted price) live in Postgres.

## Linking API ↔ AI in both directions

The link is `trace_id` plus the stamped `(method, path, consumer_id, app_id)`. Every jump is a
URL, so a link can be shared.

| From | To | How it looks |
|---|---|---|
| Request drawer, Timeline | AI call detail | LLM spans get a chip: `claude-sonnet-5-5 · 3.2k→410 tok · $0.012`. Clicking it opens the call. |
| Request log row | Request's AI calls | A small "AI $0.012" cell when the request made LLM calls |
| Endpoint detail | AI view filtered to the endpoint | Tiles: AI cost/request, tokens/request, AI share of latency. "View AI calls →" goes to `/project/x/ai?endpoint=POST /summarize` |
| Consumer detail | AI view filtered to the consumer | Spend, tokens, top models, top endpoints |
| Apps overview | AI view filtered to the app | AI spend column |
| AI call detail | The request that made it | Header: "Made by `POST /summarize` · consumer Acme · 14:02:11". Clicking it opens the request drawer. |
| AI → Models | Endpoints using a model | Model row expands to its endpoints, each linking to Endpoint detail |
| AI → Conversations | All requests in a session | `gen_ai.conversation.id` groups calls across requests, with each request linked |
| Unattributed call | Explains why | "Not part of a request: background job `nightly_digest`", "linked request was sampled out", or "no request found for this trace" |

## Edge cases and solutions

### A. Capture

| # | Case | Solution |
|---|---|---|
| A1 | Streaming: OpenAI sends usage only with `stream_options.include_usage` | Do **not** inject it by default: the extra chunk has an empty `choices` and breaks user code that indexes `choices[0]`. Use provider usage if present. Otherwise count output tokens from the streamed deltas with the model's tokenizer and set `usage_estimated = true`. Add an opt-in `inject_stream_usage` flag. |
| A2 | Stream aborted or client disconnects, so the usage chunk never arrives | Close the record on stream end, error or garbage collection, with tokens seen so far, `finish_reason = 'aborted'` and `usage_estimated = true`. |
| A3 | Stream created but never iterated | Finalise when the generator closes, or at request end with `finish_reason = 'not_consumed'`. Input tokens are still billed, so they are estimated. |
| A4 | Client-library retries (`max_retries`) | One row per HTTP attempt, `attempt = n`. A 429 or connection failure has cost 0 with a known reason, not NULL. |
| A5 | Error after partial generation (5xx mid-stream, content filter) | Keep the tokens seen, `status = error`, `error.type` from the provider. Cost counts what was billed. |
| A6 | `n > 1` choices, parallel tool calls | One row per API call; output tokens are the provider total. Tool calls are stored as an array on the row. |
| A7 | Reasoning tokens (o-series, extended thinking, Gemini thoughts) | Separate `reasoning` bucket, priced at the output rate unless the catalog says otherwise. |
| A8 | Prompt caching: Anthropic 5 m/1 h writes and reads, OpenAI automatic cached input, Gemini implicit/explicit | Normalise into `cache_read`, `cache_write_5m` and `cache_write_1h`, with per-provider subtraction rules covered by golden tests. |
| A9 | Embeddings, image generation, audio (TTS/STT), realtime | Store the operation type. Bill by `units` where the provider bills by image, second or character. Realtime/WebSocket is out of scope for v1 and documented. |
| A10 | Server-side tools billed per call (web search, code execution, file search) | `units` bucket with `unit_kind = 'web_search_call'`, priced per call. |
| A11 | Batch API (results arrive hours later) | Out of v1 scope. Submissions are recorded as `operation = 'batch_submit'` with no tokens. The docs say so. |
| A12 | Azure OpenAI deployment names ≠ model names | Use the response's `model` field (the real model), and keep the deployment as `request_model`. |
| A13 | Model aliases and snapshots (`gpt-4o` → `gpt-4o-2024-08-06`) and fine-tunes (`ft:gpt-4o:org:…`) | Price by response model. Match aliases through the catalog. Fine-tunes fall back to the base model's fine-tune price, then to an org override, then to NULL. |
| A14 | OpenAI-compatible servers (vLLM, Ollama, Groq, Together, DeepSeek) via `base_url` | Provider comes from the base URL host, not the client class. Self-hosted hosts (localhost, private IPs) default to "not priced". |
| A15 | Gateways (LiteLLM proxy, OpenRouter, Portkey, Cloudflare AI Gateway) | Provider = gateway and `upstream_model` = the response's model. A gateway-reported cost wins (D5). |
| A16 | The same call instrumented twice (our L1 + a customer's OpenInference/Langfuse instrumentor + LiteLLM callbacks) | Dedupe on `response_id` at ingest (D7), with a 10-minute memory window per project. |
| A17 | Framework agent spans carrying rolled-up usage | Leaf-only token counting (D7). |
| A18 | A provider SDK major version changes the response shape | Each patch is version-gated with feature detection. An unknown shape falls back to L2 raw HTTP, and the SDK logs one warning, never raises. |
| A19 | The instrumentation itself throws | Every hook is wrapped. A failure drops the AI record, never the user's call. A test injects faults into each hook. |
| A20 | Bedrock `invoke_model` with per-model body formats | Use the `converse` usage fields where present. For `invoke_model`, read the model-family parsers (Anthropic, Llama, Titan, Mistral) and fall back to the `x-amzn-bedrock-*-token-count` headers. |
| A21 | Very large prompts or base64 images in content | Content is capped at 64 KB per message and 256 KB per call, and base64 is replaced by `[image 412 KB sha256:…]`. Tokens are always the provider's count, never recomputed from truncated text. |

### B. Attribution (endpoint, consumer, app)

| # | Case | Solution |
|---|---|---|
| B1 | LLM call outside any request (cron, Celery, queue worker, startup warm-up) | Background-job attribution: `attribution = 'job'` with the job name (task name, cron name, or `apilens.job("name")` context). It shows as a pseudo-endpoint "Background · nightly_digest". |
| B2 | `set_consumer()` called after the LLM call | Stamp at request end (D4). |
| B3 | Context lost across threads (Python `ThreadPoolExecutor`, Java executors) | Python: patch `concurrent.futures` submit to copy `contextvars`. Java: provide `ApiLensExecutors.wrap()` plus Spring `TaskDecorator` auto-config. Anything still lost goes through reconcile (D8) via the propagated `traceparent`. |
| B4 | Work queued by a request and run by a worker in another process | Propagate `traceparent` plus W3C baggage (`apilens.consumer`, `apilens.endpoint`) through Celery headers, BullMQ job data, Spring `@Async`. The worker's LLM call carries the originating endpoint and consumer as `attribution = 'propagated'`. |
| B5 | Streaming endpoint (SSE): LLM call continues while the response streams | The request context stays open until the stream ends, so the call is attributed. Request latency already measures to stream end. |
| B6 | FastAPI `BackgroundTasks` and other after-response work | Context is copied, so the call is attributed to the endpoint and marked `after_response = true`. It is excluded from "AI share of latency" but included in cost. |
| B7 | Microservices: service B's LLM call serves service A's edge request | Attribute to B's local request (the service that paid). Also store `root_endpoint` from the trace's root request (filled by reconcile), so "cost by public endpoint" can be shown later. |
| B8 | No consumer identified | Bucket as "Unidentified" (the same wording as Consumers). It is shown, never dropped. |
| B9 | Unmatched route (404) or path template unknown | Use the request's stored path (already templated or `unmatched`). No new rule. |
| B10 | Multi-turn agent across many requests | `gen_ai.conversation.id` (or `apilens.set_conversation()`) groups calls. Cost per conversation is a view, not a stamp. |
| B11 | Request row sampled out, LLM row kept (D3) | The base request row always exists, so the link works. The drawer says "spans were sampled out; AI calls kept". |
| B12 | Clock skew between the services that emit the request and the LLM span | Link only by `trace_id` and ids, never by time windows. |
| B13 | Websocket connection with many messages | Attribute to the WS endpoint, with `ws_message_id` when the SDK has it. |

### C. Cost

| # | Case | Solution |
|---|---|---|
| C1 | Unknown or new model | `cost = NULL`, "price unknown" badge, and a one-click "set price" for admins (org override). History reprices automatically (D5). |
| C2 | Price changes over time | Catalog rows have `effective_from`, and the dictionary looks up the price at the call's timestamp. |
| C3 | Long-context tiers (Gemini > 200k, Claude long context, Haiku > 100k) | `pricing_tier` is computed at ingest from the input size (the tier rule is in the catalog) and stored in the rollup key. |
| C4 | Batch discount, priority/flex service tier, US-only inference surcharge | `service_tier` and `inference_geo` are taken from the response or request and stored in the rollup key. Price modifiers live in the catalog. |
| C5 | Negotiated enterprise discount, credits, free tier | Org override "−18 % on Anthropic from 2026-09-01". The UI labels figures as "list price" unless an override applies. |
| C6 | Self-hosted models (GPU per hour, not per token) | Default "not priced". An optional org override sets a per-token internal price. The real GPU cost model is out of scope. |
| C7 | Cost per request: what is the denominator? | Show both. **Cost per request** = AI cost ÷ all requests to the endpoint (true unit cost). **Cost per AI request** = ÷ requests that made ≥ 1 call. Base rows are never sampled, so the denominator is exact. |
| C8 | Semantic-cache hits (customer-side cache, no provider call) | No provider call means no row. If the customer uses `apilens.ai_cache_hit()`, a zero-cost row is recorded so the cache-hit rate is visible. |
| C9 | Floating-point drift in totals | Integer nano-USD everywhere (D6), formatted only in the UI. |
| C10 | Currency | USD only in v1, said plainly in the UI. |
| C11 | Embedding vs chat prices for the same model family | The price key is `(provider, model, operation)`. |

### D. Volume, limits, privacy, access

| # | Case | Solution |
|---|---|---|
| D1 | Runaway agent loop: 800 LLM calls in one request | Per-request cap of 500 LLM rows. After the cap, one overflow row carries the summed tokens and the count, so **cost is never lost**. An alert type: "AI calls per request > N". |
| D2 | Ingest attribute limits (64 attrs, 512-char values, nested dropped) would truncate `gen_ai.input.messages` | LLM fields are typed columns, not span attributes. Content goes through its own field and limits (A21). The OTLP normaliser reads `gen_ai.*` before the generic flattening. |
| D3 | Zero-data-retention customers | The org switch drops content at ingest (D9). Token and cost rows have no content, so they stay. |
| D4 | Who can read prompts | New permission `ai.content.read` in the OPA policy, Admin and Owner by default. Everyone else sees tokens and cost, and content shows as "hidden by permission". |
| D5 | PII in content | SDK redactors run on messages (the same `redact_body_fields` rules plus defaults for emails and keys). `piiaudit` scans the content table. |
| D6 | Retention | New signals `llm_calls` (90 d), `llm_content` (14 d), `llm_rollups_1h` (400 d), configured like the others. |
| D7 | Ingest quota | LLM rows count as 1 event each, like spans, and content bytes count toward bytes. |
| D8 | An old SDK with no AI support | The AI view stays hidden until a project has any LLM rows, and Endpoint and Consumer tiles appear only with data. Nothing empty is shown. |

### E. Latency semantics

| # | Case | Solution |
|---|---|---|
| E1 | Parallel LLM calls in one request | "AI time" is the **union** of call intervals, not the sum. The share of latency is union ÷ request latency. |
| E2 | Streaming latency | Store `ttft_ms` (time to first token) and `duration_ms`. Endpoint detail shows both. |
| E3 | After-response calls (B6) | Excluded from the latency share. |

## Frameworks: what each layer covers (v1 targets)

| Ecosystem | L1 (we patch) | L3 (we accept their spans) |
|---|---|---|
| Python | `openai`, `anthropic`, `google-genai`, `boto3` bedrock-runtime, `mistralai`, `litellm` | Pydantic AI (native OTel), OpenAI Agents SDK (trace processor), LangChain/LangGraph, LlamaIndex, CrewAI (OpenInference/OpenLLMetry instrumentors) |
| TypeScript | `openai`, `@anthropic-ai/sdk`, `@google/genai`, `@aws-sdk/client-bedrock-runtime` | Vercel AI SDK (`@ai-sdk/otel` and legacy `ai.*`), Mastra, OpenAI Agents JS, LangChain.js |
| Java | `openai-java`, `anthropic-java` | Spring AI (Micrometer `gen_ai.*`), LangChain4j (`ChatModelListener`) |
| Anything else | L2 raw HTTP on known hosts | OTLP `gen_ai.*` |

How a user connects a framework: install our SDK (L1 and L2 work with no extra code). For agent
structure, also turn on the framework's own OTel, which our SDK's OTel bridge picks up in-process.
Python has the bridge today, and TS and Java need it. One docs page per framework, each with a
copy-paste snippet.

## Out of scope for v1

Evals, prompt management, playgrounds, datasets, Batch API result costing, Realtime/WebSocket
model APIs, GPU cost modelling, and currencies other than USD.

## Sources

- OTel GenAI conventions status: https://www.dash0.com/knowledge/opentelemetry-genai-semantic-conventions-explained, https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-agent-spans/
- Sentry AI Agents dashboard: https://docs.sentry.io/product/insights/ai/agents/dashboard/
- Datadog LLM Obs ↔ APM: https://docs.datadoghq.com/llm_observability/guide/llm_observability_and_apm
- New Relic AI monitoring: https://docs.newrelic.com/docs/ai-monitoring/intro-to-ai-monitoring/
- Langfuse cost tracking (non-overlapping buckets, tiers, ingest vs inferred cost): https://langfuse.com/docs/observability/features/token-and-cost-tracking
- Anthropic prompt caching multipliers: https://docs.claude.com/en/docs/build-with-claude/prompt-caching
- OpenAI streaming usage and aborted streams: https://community.openai.com/t/cancelling-stream-does-not-show-usage/1377768
- OpenRouter usage accounting: https://openrouter.ai/docs/guides/administration/usage-accounting
- LiteLLM price map: https://docs.litellm.ai/docs/proxy/model_cost_map
- OpenInference: https://github.com/Arize-ai/openinference
- OpenAI Agents SDK tracing: https://openai.github.io/openai-agents-python/tracing/
- Vercel AI SDK telemetry: https://langfuse.com/integrations/frameworks/vercel-ai-sdk
- Pydantic AI OTel without Logfire: https://pydantic.dev/docs/ai/logfire/
- Spring AI observability: https://docs.spring.io/spring-ai/reference/observability/
- LangChain4j observability: https://docs.langchain4j.dev/tutorials/observability
