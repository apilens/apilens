-- Span sampling weight (ADR 0018). A stored span stands for
-- sampling_weight calls: 1 / the probability that its request's detail was
-- kept. Ingest sets it from the SDK's sample_rate (or an OpenTelemetry
-- tracestate threshold) and caps it at 10000. A span stored before this
-- column, or sent by an SDK that reports no rate, weighs 1.
--
-- Aggregates over stored spans weigh by it: a count is sum(sampling_weight),
-- a sum is sum(sampling_weight * x), quantiles are weighted. api_traces
-- keeps counting stored spans unweighted: it is an index of what is stored.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS sampling_weight Float64 DEFAULT 1;

-- +goose Down
ALTER TABLE api_spans DROP COLUMN IF EXISTS sampling_weight;
