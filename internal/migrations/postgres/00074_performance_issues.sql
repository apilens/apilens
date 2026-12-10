-- Performance issues (ADR 0018). A third Issue source next to exceptions and
-- error responses: findings the perfissues.scan job makes in stored traces
-- (N+1 queries, slow queries, repeated outbound HTTP calls).
--
--   issues.source    gains 'performance'
--   issues.detector  which detector raised a performance Issue; '' otherwise
--
-- perf_issue_state is the job's watermark per project: every trace whose
-- first stored span started at or before scanned_through has been scanned,
-- and so has every trace that started exactly then with an id up to
-- scanned_trace_id (the tiebreak of the job's paging).

-- +goose Up
ALTER TABLE issues DROP CONSTRAINT IF EXISTS issues_source_check;
ALTER TABLE issues ADD CONSTRAINT issues_source_check CHECK (source IN ('exception', 'response', 'performance'));
ALTER TABLE issues ADD COLUMN IF NOT EXISTS detector text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS perf_issue_state (
    project_id       uuid        PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
    scanned_through  timestamptz NOT NULL,
    scanned_trace_id text        NOT NULL DEFAULT ''
);

-- +goose Down
DROP TABLE IF EXISTS perf_issue_state;
DELETE FROM issues WHERE source = 'performance';
ALTER TABLE issues DROP COLUMN IF EXISTS detector;
ALTER TABLE issues DROP CONSTRAINT IF EXISTS issues_source_check;
ALTER TABLE issues ADD CONSTRAINT issues_source_check CHECK (source IN ('exception', 'response'));
