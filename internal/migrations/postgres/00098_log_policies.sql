-- Application log policy: what ingest stores of one app's logs. One row per
-- app; an app without a row stores every line. min_level is the lowest level
-- stored (TRACE to ERROR; ERROR and above are always stored), empty meaning
-- no minimum. drops holds the logger and message drop rules as a JSON array,
-- so adding a rule kind needs no schema change.

-- +goose Up
CREATE TABLE IF NOT EXISTS log_policies (
    app_id     uuid PRIMARY KEY REFERENCES apps (id),
    min_level  text        NOT NULL DEFAULT '' CHECK (min_level IN ('', 'TRACE', 'DEBUG', 'INFO', 'WARNING', 'ERROR')),
    drops      jsonb       NOT NULL DEFAULT '[]',
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid        REFERENCES users (id) ON DELETE SET NULL
);

-- +goose Down
DROP TABLE IF EXISTS log_policies;
