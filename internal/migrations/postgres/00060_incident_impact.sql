-- Impact of an Incident (ADR 0014): who and what it hurt, cached on the
-- Incident. The full Impact (Affected consumers, Anonymous traffic, endpoints)
-- is read from raw requests; these columns hold the summary the list and the
-- notifications show.
--
-- affected_consumers counts identified Consumers that received a failed or
-- degraded response; anonymous_share is the fraction of the failures that
-- carried no Consumer; endpoint_count the endpoints that failed;
-- peak_failing_share the highest fraction of one minute's requests that
-- failed. All are NULL until the first computation (impact_at).
-- impact_final is set when the summary was computed for a resolved Incident;
-- it is never written again.

-- +goose Up
ALTER TABLE incidents
    ADD COLUMN IF NOT EXISTS affected_consumers integer CHECK (affected_consumers >= 0),
    ADD COLUMN IF NOT EXISTS anonymous_share    float8  CHECK (anonymous_share BETWEEN 0 AND 1),
    ADD COLUMN IF NOT EXISTS endpoint_count     integer CHECK (endpoint_count >= 0),
    ADD COLUMN IF NOT EXISTS peak_failing_share float8  CHECK (peak_failing_share BETWEEN 0 AND 1),
    ADD COLUMN IF NOT EXISTS impact_at          timestamptz,
    ADD COLUMN IF NOT EXISTS impact_final       boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE incidents
    DROP COLUMN IF EXISTS impact_final,
    DROP COLUMN IF EXISTS impact_at,
    DROP COLUMN IF EXISTS peak_failing_share,
    DROP COLUMN IF EXISTS endpoint_count,
    DROP COLUMN IF EXISTS anonymous_share,
    DROP COLUMN IF EXISTS affected_consumers;
