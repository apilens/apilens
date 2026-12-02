-- LLM calls reported as framework spans (ADR 0011, plan P7.3, spec D8).
--
-- OTLP spans carry no endpoint or consumer, and a framework's span may
-- arrive before the request row of its trace. Ingest writes the calls it
-- derives from GenAI spans here; the reconcile job (internal/llmreconcile,
-- every 60 s) joins them on trace_id to api_requests and moves each one to
-- api_llm_calls exactly once: with the request's method, path and consumer
-- when one is found, or as attribution 'none' once 10 minutes have passed.
-- api_llm_calls is append-once, so its rollups never count a call twice.
--
-- Rows never leave by mutation. The table is a ReplacingMergeTree keyed by
-- the call's span and partitioned by the call's own day: the job writes a
-- newer version of a row (same timestamp, so the same partition, as is an
-- exporter's retry of the span) to count a failed attempt or, with
-- moved = 1, to mark it moved or dropped, and reads with FINAL. A late
-- retry of the export (version 0) can never revive a moved row.
--
-- Rows go only by whole partitions: the TTL is on the call's day, so a row
-- and every version of it expire together (no row-level DELETE WHERE that
-- could drop a mark and keep its original). Ingest refuses calls older than
-- 7 days, the job moves (as 'none' if it must) any call older than 6 days
-- and reads none older than 8, so nothing is dropped unprocessed unless the
-- job is down for days; it meters what is left (internal/llmreconcile).
-- Retention is fixed (internal/retention: llm_calls_pending).
--
-- api_llm_calls_dead keeps the calls the job proved it cannot store on
-- their own (a poison row), with the error, for 30 days, instead of
-- discarding them (internal/retention: llm_calls_dead).
--
-- root_endpoint on api_llm_calls is "METHOD /path" of the trace's root
-- request when the call's own request is not the root (B7: service B's call
-- serving service A's edge request), filled by the reconcile job.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS api_llm_calls_pending
(
    project_id             UUID,
    app_id                 UUID,
    environment            LowCardinality(String),
    timestamp              DateTime64(3, 'UTC'),
    trace_id               String,
    span_id                String,
    parent_span_id         String,
    response_id            String,
    provider               LowCardinality(String),
    request_model          LowCardinality(String),
    response_model         LowCardinality(String),
    operation              LowCardinality(String),
    pricing_tier           LowCardinality(String),
    service_tier           LowCardinality(String),
    input_tokens           UInt64,
    cache_read_tokens      UInt64,
    cache_write_5m_tokens  UInt64,
    cache_write_1h_tokens  UInt64,
    output_tokens          UInt64,
    reasoning_tokens       UInt64,
    audio_in_tokens        UInt64,
    audio_out_tokens       UInt64,
    image_in_tokens        UInt64,
    units                  Float64,
    unit_kind              LowCardinality(String),
    provider_cost_nusd     Nullable(UInt64),
    status                 LowCardinality(String),
    error_type             LowCardinality(String),
    finish_reason          LowCardinality(String),
    attempt                UInt16,
    streaming              UInt8,
    usage_estimated        UInt8,
    duration_ms            Float64,
    ttft_ms                Nullable(Float64),
    agent_name             LowCardinality(String),
    conversation_id        String,
    tool_calls             Array(LowCardinality(String)),
    capture_layer          LowCardinality(String),
    sdk_name               LowCardinality(String),
    release                LowCardinality(String),
    received_at            DateTime64(3, 'UTC'),
    attempts               UInt8 DEFAULT 0,
    moved                  UInt8 DEFAULT 0,
    version                UInt64 DEFAULT 0
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toDate(timestamp)
ORDER BY (project_id, trace_id, span_id)
TTL toDate(timestamp) + INTERVAL 9 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE TABLE IF NOT EXISTS api_llm_calls_dead
(
    project_id   UUID,
    app_id       UUID,
    trace_id     String,
    span_id      String,
    timestamp    DateTime64(3, 'UTC'),
    received_at  DateTime64(3, 'UTC'),
    attempts     UInt8,
    error        String,
    call         String,
    dead_at      DateTime64(3, 'UTC')
)
ENGINE = MergeTree
PARTITION BY toDate(dead_at)
ORDER BY (project_id, dead_at, trace_id, span_id)
TTL toDateTime(dead_at) + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1;

ALTER TABLE api_llm_calls ADD COLUMN IF NOT EXISTS root_endpoint String AFTER release;

-- +goose Down
ALTER TABLE api_llm_calls DROP COLUMN IF EXISTS root_endpoint;
DROP TABLE IF EXISTS api_llm_calls_dead;
DROP TABLE IF EXISTS api_llm_calls_pending;
