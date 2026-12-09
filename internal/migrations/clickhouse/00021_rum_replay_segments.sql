-- Session replay segments (ADR 0020). A replay is the recording of one RUM
-- session (ADR 0019) and shares its session_id. The browser SDK records the
-- DOM and sends it as numbered segments, a few seconds each; one row is one
-- segment.
--
--   segment_id         0, 1, 2, ... per session, with no gaps
--   first_timestamp    time of the segment's first and last recorder event
--   last_timestamp
--   event_count        recorder events in the payload
--   size_bytes         payload size, uncompressed
--   has_full_snapshot  the segment holds a full DOM snapshot: playback can
--                      start from it
--   replay_type        session: recorded from the session's start
--                      buffer:  kept because an error happened; the recording
--                               starts up to two minutes before it
--   payload            the recorder events, a JSON array, as the SDK sent
--                      them. The server does not parse it; the player does.
--
-- What is on the page is masked in the browser before it is sent, so the
-- payload holds no text the app did not choose to show. No client IP and no
-- raw User-Agent is stored, as in rum_events.
--
-- A segment sent twice keeps one row (the latest received_at) once parts
-- merge; readers use FINAL. List and summary queries never read payload.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS rum_replay_segments
(
    project_id        UUID,
    app_id            UUID,
    environment       LowCardinality(String),
    session_id        UUID,
    segment_id        UInt32,
    received_at       DateTime64(3, 'UTC') DEFAULT now64(3),
    first_timestamp   DateTime64(3, 'UTC'),
    last_timestamp    DateTime64(3, 'UTC'),
    event_count       UInt32,
    size_bytes        UInt64,
    has_full_snapshot UInt8,
    replay_type       LowCardinality(String),
    payload           String CODEC(ZSTD(3)),
    release           LowCardinality(String),
    sdk_name          LowCardinality(String),
    origin            LowCardinality(String),
    browser_name      LowCardinality(String),
    browser_version   LowCardinality(String),
    os_name           LowCardinality(String),
    device_type       LowCardinality(String)
)
ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toDate(first_timestamp)
ORDER BY (project_id, session_id, segment_id)
TTL toDateTime(first_timestamp) + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1;

-- +goose Down
DROP TABLE IF EXISTS rum_replay_segments;
