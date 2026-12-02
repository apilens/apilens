-- LLM call content (plan P8.1, spec D9): the prompt messages and the reply of
-- an LLM call, sent only when an SDK opted in (off by default) and the
-- project and org allow storing it. Its own tables, its own retention
-- (retention.llm_content, 14 days by default) and its own permission
-- (ai.content.read) keep the most sensitive data in the stack apart from the
-- call rows, which carry tokens and cost and never any text.
--
-- Messages are stored once per project by the sha256 of their canonical JSON
-- (api_llm_content_blobs), so a system prompt repeated on 10 000 calls is one
-- row; api_llm_content maps each call (by the call identity the query layer
-- uses: app, start, attempt, trace, span, model asked for, response id) to its
-- messages in order. A blob's timestamp is when the edge last wrote it plus
-- the window in which it skips writing it again, so it never expires before a
-- call that names it (ReplacingMergeTree keeps the newest copy of a day).
-- Blobs are partitioned by day like the mapping, so whole parts drop at the
-- retention period (ttl_only_drop_parts) instead of lingering a month; the
-- price is one copy of a repeated system prompt per day, not one per call.
--
-- `apilens migrate` applies retention.llm_content to both tables
-- (internal/migrations/retention.go).

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS api_llm_content
(
    project_id       UUID,
    app_id           UUID,
    environment      LowCardinality(String),
    timestamp        DateTime64(3, 'UTC'),
    attempt          UInt16,
    trace_id         String,
    span_id          String,
    request_model    LowCardinality(String),
    response_id      String,
    conversation_id  String,
    method           LowCardinality(String),
    path             String,
    message_roles    Array(LowCardinality(String)),
    message_hashes   Array(String),
    reply_hash       String,
    truncated        UInt8,
    INDEX idx_trace_id trace_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_conversation_id conversation_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toDate(timestamp)
ORDER BY (project_id, app_id, toStartOfHour(timestamp), timestamp)
TTL toDateTime(timestamp) + INTERVAL 14 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE TABLE IF NOT EXISTS api_llm_content_blobs
(
    project_id  UUID,
    hash        String,
    timestamp   DateTime64(3, 'UTC'),
    message     String CODEC(ZSTD(3))
)
ENGINE = ReplacingMergeTree(timestamp)
PARTITION BY toDate(timestamp)
ORDER BY (project_id, hash)
TTL toDateTime(timestamp) + INTERVAL 14 DAY
SETTINGS ttl_only_drop_parts = 1;

-- +goose Down
DROP TABLE IF EXISTS api_llm_content_blobs;
DROP TABLE IF EXISTS api_llm_content;
