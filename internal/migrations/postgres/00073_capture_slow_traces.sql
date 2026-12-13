-- Remote control of slow-trace keeping (ADR 0018), part of an app's capture
-- policy and returned on every heartbeat. SDKs keep the detail of a slow
-- request whatever the sampling draw. Like the rest of the policy these can
-- only narrow that: keep_slow_traces false turns slow keeping off, and
-- slow_trace_ms raises the SDK's 1 s floor (NULL leaves the SDK's own
-- threshold). They never turn on what the SDK's local config turned off and
-- never lower the threshold.

-- +goose Up
ALTER TABLE capture_policies
    ADD COLUMN IF NOT EXISTS keep_slow_traces boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS slow_trace_ms    integer NULL
        CHECK (slow_trace_ms BETWEEN 1000 AND 600000);

-- +goose Down
ALTER TABLE capture_policies
    DROP COLUMN IF EXISTS slow_trace_ms,
    DROP COLUMN IF EXISTS keep_slow_traces;
