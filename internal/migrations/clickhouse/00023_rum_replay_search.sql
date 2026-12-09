-- Search inside session replays (ADR 0024). When the ingest role stores a
-- segment it copies the clicks and the console lines out of the recorder
-- events into array columns on the segment's row, so that the list can find
-- a recording by what was clicked or printed without reading a payload:
--
--   click_at, click_target, click_text         one entry per click: when, the
--                                              element (a selector), and what
--                                              it said, when text is not masked
--   console_at, console_level, console_message one entry per console line
--
-- The arrays of a kind have the same length. Segments stored before this
-- migration have none and match no search.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE rum_replay_segments
    ADD COLUMN IF NOT EXISTS click_at        Array(DateTime64(3, 'UTC')),
    ADD COLUMN IF NOT EXISTS click_target    Array(String) CODEC(ZSTD(3)),
    ADD COLUMN IF NOT EXISTS click_text      Array(String) CODEC(ZSTD(3)),
    ADD COLUMN IF NOT EXISTS console_at      Array(DateTime64(3, 'UTC')),
    ADD COLUMN IF NOT EXISTS console_level   Array(LowCardinality(String)),
    ADD COLUMN IF NOT EXISTS console_message Array(String) CODEC(ZSTD(3));

-- +goose Down
ALTER TABLE rum_replay_segments
    DROP COLUMN IF EXISTS click_at,
    DROP COLUMN IF EXISTS click_target,
    DROP COLUMN IF EXISTS click_text,
    DROP COLUMN IF EXISTS console_at,
    DROP COLUMN IF EXISTS console_level,
    DROP COLUMN IF EXISTS console_message;
