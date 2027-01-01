-- Idempotent inserts. The sink tags every batch with a token
-- (insert_deduplication_token) and reuses it when it retries the batch, when
-- an attempt timed out after ClickHouse had already stored it, and when it
-- replays the batch from the disk spool; an insert that names no token gets
-- a fresh one, so equal blocks are never mistaken for repeats. On a
-- non-replicated MergeTree a repeated token is skipped only within
-- non_replicated_deduplication_window recent blocks, which is 0 (off) by
-- default; 10000 blocks cover hours of batches.
--
-- A block skipped in a source table is still pushed to its materialized
-- views (ClickHouse 26.8), each with a token derived from the batch's. So
-- every table a materialized view fills from these tables gets the window
-- too, or the rollups would count a retried batch twice. api_span_attribution
-- is left out: it is a ReplacingMergeTree that folds repeats anyway, and the
-- span attribution job also writes it directly without a token.
--
-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_requests MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_logs MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_spans MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_deploys MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE app_instance_resources MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE rum_events MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE rum_replay_segments MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE ingest_outcomes MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_requests_1m MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_requests_1h MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_requests_instance_1m MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_consumers MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_request_fields MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_errors_1m MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_errors_1h MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_traces MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_deps_1m MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_deps_1h MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_log_fields MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE app_instance_resources_1h MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_releases_1m MODIFY SETTING non_replicated_deduplication_window = 10000;
ALTER TABLE api_release_errors_1m MODIFY SETTING non_replicated_deduplication_window = 10000;

-- +goose Down
ALTER TABLE api_requests RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_logs RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_spans RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_deploys RESET SETTING non_replicated_deduplication_window;
ALTER TABLE app_instance_resources RESET SETTING non_replicated_deduplication_window;
ALTER TABLE rum_events RESET SETTING non_replicated_deduplication_window;
ALTER TABLE rum_replay_segments RESET SETTING non_replicated_deduplication_window;
ALTER TABLE ingest_outcomes RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_requests_1m RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_requests_1h RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_requests_instance_1m RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_consumers RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_request_fields RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_errors_1m RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_errors_1h RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_traces RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_deps_1m RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_deps_1h RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_log_fields RESET SETTING non_replicated_deduplication_window;
ALTER TABLE app_instance_resources_1h RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_releases_1m RESET SETTING non_replicated_deduplication_window;
ALTER TABLE api_release_errors_1m RESET SETTING non_replicated_deduplication_window;
