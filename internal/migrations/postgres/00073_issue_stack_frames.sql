-- The representative stack of an Issue (ADR 0021, Incidents v2 ticket 03): the
-- parsed frames (internal/stacktrace) of its latest occurrence, kept by the
-- upkeep job so the Issue page still shows a stack after the raw logs have
-- aged out of ClickHouse. NULL for response Issues and for exceptions of a
-- runtime the parser does not read.

-- +goose Up
ALTER TABLE issues ADD COLUMN IF NOT EXISTS stack_frames jsonb;

-- +goose Down
ALTER TABLE issues DROP COLUMN IF EXISTS stack_frames;
