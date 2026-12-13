-- Replay payloads in an object store (ADR 0021). With replay.storage.backend
-- set to s3 the recorder events of a segment are an object in a bucket and
-- the row keeps the object's key:
--
--   payload_key  empty: the events are in the payload column (the default
--                backend). Otherwise payload is empty and this is the key of
--                the object, relative to the configured prefix:
--                <project_id>/<YYYY-MM-DD>/<session_id>/<segment_id>.json.zst
--
-- Readers look at the row, not at the configuration, so recordings made
-- before a change of backend stay playable.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE rum_replay_segments ADD COLUMN IF NOT EXISTS payload_key String DEFAULT '' AFTER payload;

-- +goose Down
ALTER TABLE rum_replay_segments DROP COLUMN IF EXISTS payload_key;
