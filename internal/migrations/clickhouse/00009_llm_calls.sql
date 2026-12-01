-- LLM calls (ADR 0011): one row per call an app made to an LLM provider,
-- with the endpoint and consumer of the request that made it already
-- stamped by the SDK. These rows are never sampled, so the rollups are exact.
--
-- Token buckets never overlap: input_tokens excludes cache reads and writes,
-- output_tokens excludes reasoning. Cost is not stored. The query layer prices
-- the buckets from the price catalog at the call's time, so a price added or
-- corrected later reprices history. provider_cost_nusd is what a gateway
-- reported (nano-USD), NULL when none did; cost_source in the rollups keeps
-- those rows apart so they are never priced twice.
--
-- The rollups are keyed by everything the price depends on (model,
-- operation, pricing_tier, service_tier, unit_kind), so the query multiplies
-- summed buckets by one price per group. `apilens migrate` applies
-- retention.llm_calls, retention.llm_rollups_1m, retention.llm_rollups_1h and
-- retention.llm_consumer_rollups_1h on top (internal/migrations/retention.go).

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS api_llm_calls
(
    project_id             UUID,
    app_id                 UUID,
    environment            LowCardinality(String),
    timestamp              DateTime64(3, 'UTC'),
    trace_id               String,
    span_id                String,
    response_id            String,
    attribution            LowCardinality(String),
    method                 LowCardinality(String),
    path                   String,
    consumer_id            String,
    consumer_name          String,
    consumer_group         LowCardinality(String),
    job_name               String,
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
    after_response         UInt8,
    duration_ms            Float64,
    ttft_ms                Nullable(Float64),
    agent_name             LowCardinality(String),
    conversation_id        String,
    tool_calls             Array(LowCardinality(String)),
    capture_layer          LowCardinality(String),
    sdk_name               LowCardinality(String),
    release                LowCardinality(String),
    model                  LowCardinality(String) MATERIALIZED if(response_model != '', response_model, request_model),
    INDEX idx_trace_id trace_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_consumer_id consumer_id TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_conversation_id conversation_id TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toDate(timestamp)
ORDER BY (project_id, app_id, toStartOfHour(timestamp), environment, path, method, timestamp)
TTL toDateTime(timestamp) + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE TABLE IF NOT EXISTS api_llm_1m
(
    project_id             UUID,
    app_id                 UUID,
    environment            LowCardinality(String),
    bucket                 DateTime('UTC'),
    attribution            LowCardinality(String),
    method                 LowCardinality(String),
    path                   String,
    job_name               String,
    provider               LowCardinality(String),
    model                  LowCardinality(String),
    operation              LowCardinality(String),
    pricing_tier           LowCardinality(String),
    service_tier           LowCardinality(String),
    unit_kind              LowCardinality(String),
    cost_source            LowCardinality(String),
    calls                  SimpleAggregateFunction(sum, UInt64),
    errors                 SimpleAggregateFunction(sum, UInt64),
    estimated_calls        SimpleAggregateFunction(sum, UInt64),
    input_tokens           SimpleAggregateFunction(sum, UInt64),
    cache_read_tokens      SimpleAggregateFunction(sum, UInt64),
    cache_write_5m_tokens  SimpleAggregateFunction(sum, UInt64),
    cache_write_1h_tokens  SimpleAggregateFunction(sum, UInt64),
    output_tokens          SimpleAggregateFunction(sum, UInt64),
    reasoning_tokens       SimpleAggregateFunction(sum, UInt64),
    audio_in_tokens        SimpleAggregateFunction(sum, UInt64),
    audio_out_tokens       SimpleAggregateFunction(sum, UInt64),
    image_in_tokens        SimpleAggregateFunction(sum, UInt64),
    units                  SimpleAggregateFunction(sum, Float64),
    provider_cost_nusd     SimpleAggregateFunction(sum, UInt64),
    duration_sum_ms        SimpleAggregateFunction(sum, Float64),
    duration               AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), Float64),
    ttft                   AggregateFunction(quantilesTDigestIf(0.5, 0.95, 0.99), Float64, UInt8)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (project_id, app_id, environment, bucket, path, method, attribution, job_name, provider, model,
          operation, pricing_tier, service_tier, unit_kind, cost_source)
TTL bucket + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_llm_1m_mv TO api_llm_1m AS
SELECT
    project_id, app_id, environment,
    toStartOfMinute(timestamp) AS bucket,
    attribution, method, path, job_name, provider,
    if(response_model != '', response_model, request_model) AS model,
    operation, pricing_tier, service_tier, unit_kind,
    if(api_llm_calls.provider_cost_nusd IS NULL, 'catalog', 'provider') AS cost_source,
    count() AS calls,
    countIf(status = 'error') AS errors,
    countIf(usage_estimated = 1) AS estimated_calls,
    sum(input_tokens) AS input_tokens,
    sum(cache_read_tokens) AS cache_read_tokens,
    sum(cache_write_5m_tokens) AS cache_write_5m_tokens,
    sum(cache_write_1h_tokens) AS cache_write_1h_tokens,
    sum(output_tokens) AS output_tokens,
    sum(reasoning_tokens) AS reasoning_tokens,
    sum(audio_in_tokens) AS audio_in_tokens,
    sum(audio_out_tokens) AS audio_out_tokens,
    sum(image_in_tokens) AS image_in_tokens,
    sum(units) AS units,
    sum(ifNull(api_llm_calls.provider_cost_nusd, 0)) AS provider_cost_nusd,
    sum(duration_ms) AS duration_sum_ms,
    quantilesTDigestState(0.5, 0.95, 0.99)(duration_ms) AS duration,
    quantilesTDigestIfState(0.5, 0.95, 0.99)(ifNull(ttft_ms, 0), toUInt8(ttft_ms IS NOT NULL)) AS ttft
FROM api_llm_calls
GROUP BY project_id, app_id, environment, bucket, attribution, method, path, job_name, provider, model,
         operation, pricing_tier, service_tier, unit_kind, cost_source;

CREATE TABLE IF NOT EXISTS api_llm_1h
(
    project_id             UUID,
    app_id                 UUID,
    environment            LowCardinality(String),
    bucket                 DateTime('UTC'),
    attribution            LowCardinality(String),
    method                 LowCardinality(String),
    path                   String,
    job_name               String,
    provider               LowCardinality(String),
    model                  LowCardinality(String),
    operation              LowCardinality(String),
    pricing_tier           LowCardinality(String),
    service_tier           LowCardinality(String),
    unit_kind              LowCardinality(String),
    cost_source            LowCardinality(String),
    calls                  SimpleAggregateFunction(sum, UInt64),
    errors                 SimpleAggregateFunction(sum, UInt64),
    estimated_calls        SimpleAggregateFunction(sum, UInt64),
    input_tokens           SimpleAggregateFunction(sum, UInt64),
    cache_read_tokens      SimpleAggregateFunction(sum, UInt64),
    cache_write_5m_tokens  SimpleAggregateFunction(sum, UInt64),
    cache_write_1h_tokens  SimpleAggregateFunction(sum, UInt64),
    output_tokens          SimpleAggregateFunction(sum, UInt64),
    reasoning_tokens       SimpleAggregateFunction(sum, UInt64),
    audio_in_tokens        SimpleAggregateFunction(sum, UInt64),
    audio_out_tokens       SimpleAggregateFunction(sum, UInt64),
    image_in_tokens        SimpleAggregateFunction(sum, UInt64),
    units                  SimpleAggregateFunction(sum, Float64),
    provider_cost_nusd     SimpleAggregateFunction(sum, UInt64),
    duration_sum_ms        SimpleAggregateFunction(sum, Float64),
    duration               AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), Float64),
    ttft                   AggregateFunction(quantilesTDigestIf(0.5, 0.95, 0.99), Float64, UInt8)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY (project_id, app_id, environment, bucket, path, method, attribution, job_name, provider, model,
          operation, pricing_tier, service_tier, unit_kind, cost_source)
TTL bucket + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_llm_1h_mv TO api_llm_1h AS
SELECT
    project_id, app_id, environment,
    toStartOfHour(timestamp) AS bucket,
    attribution, method, path, job_name, provider,
    if(response_model != '', response_model, request_model) AS model,
    operation, pricing_tier, service_tier, unit_kind,
    if(api_llm_calls.provider_cost_nusd IS NULL, 'catalog', 'provider') AS cost_source,
    count() AS calls,
    countIf(status = 'error') AS errors,
    countIf(usage_estimated = 1) AS estimated_calls,
    sum(input_tokens) AS input_tokens,
    sum(cache_read_tokens) AS cache_read_tokens,
    sum(cache_write_5m_tokens) AS cache_write_5m_tokens,
    sum(cache_write_1h_tokens) AS cache_write_1h_tokens,
    sum(output_tokens) AS output_tokens,
    sum(reasoning_tokens) AS reasoning_tokens,
    sum(audio_in_tokens) AS audio_in_tokens,
    sum(audio_out_tokens) AS audio_out_tokens,
    sum(image_in_tokens) AS image_in_tokens,
    sum(units) AS units,
    sum(ifNull(api_llm_calls.provider_cost_nusd, 0)) AS provider_cost_nusd,
    sum(duration_ms) AS duration_sum_ms,
    quantilesTDigestState(0.5, 0.95, 0.99)(duration_ms) AS duration,
    quantilesTDigestIfState(0.5, 0.95, 0.99)(ifNull(ttft_ms, 0), toUInt8(ttft_ms IS NOT NULL)) AS ttft
FROM api_llm_calls
GROUP BY project_id, app_id, environment, bucket, attribution, method, path, job_name, provider, model,
         operation, pricing_tier, service_tier, unit_kind, cost_source;

-- Per consumer: who spends the budget. Unidentified consumers keep
-- consumer_id = '' and show as "Unidentified".
CREATE TABLE IF NOT EXISTS api_llm_consumer_1h
(
    project_id             UUID,
    app_id                 UUID,
    environment            LowCardinality(String),
    bucket                 DateTime('UTC'),
    consumer_id            String,
    consumer_name          SimpleAggregateFunction(anyLast, String),
    consumer_group         SimpleAggregateFunction(anyLast, String),
    provider               LowCardinality(String),
    model                  LowCardinality(String),
    operation              LowCardinality(String),
    pricing_tier           LowCardinality(String),
    service_tier           LowCardinality(String),
    unit_kind              LowCardinality(String),
    cost_source            LowCardinality(String),
    calls                  SimpleAggregateFunction(sum, UInt64),
    errors                 SimpleAggregateFunction(sum, UInt64),
    input_tokens           SimpleAggregateFunction(sum, UInt64),
    cache_read_tokens      SimpleAggregateFunction(sum, UInt64),
    cache_write_5m_tokens  SimpleAggregateFunction(sum, UInt64),
    cache_write_1h_tokens  SimpleAggregateFunction(sum, UInt64),
    output_tokens          SimpleAggregateFunction(sum, UInt64),
    reasoning_tokens       SimpleAggregateFunction(sum, UInt64),
    audio_in_tokens        SimpleAggregateFunction(sum, UInt64),
    audio_out_tokens       SimpleAggregateFunction(sum, UInt64),
    image_in_tokens        SimpleAggregateFunction(sum, UInt64),
    units                  SimpleAggregateFunction(sum, Float64),
    provider_cost_nusd     SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY (project_id, app_id, environment, bucket, consumer_id, provider, model, operation, pricing_tier,
          service_tier, unit_kind, cost_source)
TTL bucket + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_llm_consumer_1h_mv TO api_llm_consumer_1h AS
SELECT
    project_id, app_id, environment,
    toStartOfHour(timestamp) AS bucket,
    consumer_id,
    anyLast(consumer_name) AS consumer_name,
    anyLast(toString(consumer_group)) AS consumer_group,
    provider,
    if(response_model != '', response_model, request_model) AS model,
    operation, pricing_tier, service_tier, unit_kind,
    if(api_llm_calls.provider_cost_nusd IS NULL, 'catalog', 'provider') AS cost_source,
    count() AS calls,
    countIf(status = 'error') AS errors,
    sum(input_tokens) AS input_tokens,
    sum(cache_read_tokens) AS cache_read_tokens,
    sum(cache_write_5m_tokens) AS cache_write_5m_tokens,
    sum(cache_write_1h_tokens) AS cache_write_1h_tokens,
    sum(output_tokens) AS output_tokens,
    sum(reasoning_tokens) AS reasoning_tokens,
    sum(audio_in_tokens) AS audio_in_tokens,
    sum(audio_out_tokens) AS audio_out_tokens,
    sum(image_in_tokens) AS image_in_tokens,
    sum(units) AS units,
    sum(ifNull(api_llm_calls.provider_cost_nusd, 0)) AS provider_cost_nusd
FROM api_llm_calls
GROUP BY project_id, app_id, environment, bucket, consumer_id, provider, model, operation, pricing_tier,
         service_tier, unit_kind, cost_source;

-- +goose Down
DROP VIEW IF EXISTS api_llm_consumer_1h_mv;
DROP TABLE IF EXISTS api_llm_consumer_1h;
DROP VIEW IF EXISTS api_llm_1h_mv;
DROP TABLE IF EXISTS api_llm_1h;
DROP VIEW IF EXISTS api_llm_1m_mv;
DROP TABLE IF EXISTS api_llm_1m;
DROP TABLE IF EXISTS api_llm_calls;
