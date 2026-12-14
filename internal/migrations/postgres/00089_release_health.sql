-- Release health (ADR 0026): the bad-release check. A minute job
-- (internal/releases, health.go) compares each release environment that is
-- due with the previous release of the app in that environment over the same
-- number of requests, and judges it:
--
--   faulty   the 5xx rate rose by at least 1 point and at least doubled, or
--            a new exception type (absent from the previous release's
--            window) has at least 10 events, or an endpoint that served
--            before fails (5xx) at least 5 points more
--   watch    p95 rose by at least 50% and at least 50 ms, without the above
--   healthy  none of that
--   unknown  not enough traffic on either side, or no previous release
--
--   releases  1 ──< release_health_checks.release_id           (cascade)
--   releases  1 ──< release_health_checks.previous_release_id  (set null)
--   projects  1 ──< release_health_checks.project_id           (cascade)
--   releases  1 ──< incidents.cause_release_id                 (set null)
--
-- release_health_checks is the evidence of the comparison, kept 400 days
-- from checked_at like incident evidence (releases.health_retention job).
-- A row is one verdict run: while the verdict and the release compared
-- against stay the same, each check updates the latest row (checked_at,
-- reasons, evidence); a changed verdict starts a new row, so the history of
-- verdicts stays without one row every five minutes.
--
--   reasons   [{kind: server_errors|new_exception|endpoint|latency, text,
--              rule, before, after, unit, ...}] the signals that decided
--   evidence  {current: {from, to, metrics}, previous: {id, version, from,
--              to, metrics} | null, new_exceptions: [{fingerprint_version,
--              fingerprint, title, count}], endpoints: [{method, path,
--              before, after}] (those that got worse, at most 20)}
--
-- release_environments gains health_since (when health last changed; a
-- verdict that has not moved for 6 hours after adoption is no longer
-- re-checked) and alert_id (the open Alert the check raised while the
-- release environment is faulty, which joins or opens its Incident).
--
-- incidents.cause_release_id is the release an Incident is blamed on: set by
-- the release check when its Alert opens or joins the Incident.

-- +goose Up
ALTER TABLE release_environments
    ADD COLUMN IF NOT EXISTS health_since timestamptz,
    ADD COLUMN IF NOT EXISTS alert_id     uuid;

ALTER TABLE incidents
    ADD COLUMN IF NOT EXISTS cause_release_id uuid REFERENCES releases (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS incidents_cause_release ON incidents (cause_release_id)
    WHERE cause_release_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS release_health_checks (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    release_id          uuid        NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
    environment         text        NOT NULL CHECK (length(environment) BETWEEN 1 AND 64),
    previous_release_id uuid        REFERENCES releases (id) ON DELETE SET NULL,
    first_checked_at    timestamptz NOT NULL,
    checked_at          timestamptz NOT NULL,
    verdict             text        NOT NULL CHECK (verdict IN ('healthy', 'watch', 'faulty', 'unknown')),
    reasons             jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reasons) = 'array'),
    evidence            jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(evidence) = 'object')
);
-- The latest check of a release environment.
CREATE INDEX IF NOT EXISTS release_health_checks_release
    ON release_health_checks (release_id, environment, checked_at DESC);
-- The retention job.
CREATE INDEX IF NOT EXISTS release_health_checks_checked ON release_health_checks (checked_at);

-- +goose Down
DROP TABLE IF EXISTS release_health_checks;
DROP INDEX IF EXISTS incidents_cause_release;
ALTER TABLE incidents DROP COLUMN IF EXISTS cause_release_id;
ALTER TABLE release_environments
    DROP COLUMN IF EXISTS alert_id,
    DROP COLUMN IF EXISTS health_since;
