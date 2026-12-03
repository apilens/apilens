-- Incidents (ADR 0012, 0015): the object a person responds to, grouping the
-- Alerts (alert_events rows) of one project and environment.
--
--   projects 1 ── 1 incident_refs.project_id
--   projects 1 ── * incidents.project_id
--   incidents 1 ── * incident_timeline.incident_id
--   incidents 1 ── * alert_events.incident_id
--
-- incident_refs: the last reference number handed out in a project. A new
-- Incident takes last_ref + 1 inside the transaction that opens it, so
-- openings of one project serialise on this row and never get the same
-- number; a rolled-back opening hands nothing out.
--
-- incidents: ref is the per-project number shown as INC-<ref>. cause_key
-- names what grouped the Alerts ("src:<kind>:<source id>:<app>:<env>:<endpoint>"
-- until a Cause exists). title and severity are generated until a person
-- edits them (title_edited, severity_overridden). state open or resolved
-- (acknowledged arrives with the respond actions); resolved_at is set
-- exactly when resolved. app_ids are the apps its Alerts cover.
--
-- incident_timeline: the append-only record of an Incident. kind is one of
-- the Go TimelineKind values (opened, alert_joined, alert_resolved,
-- resolved, ...); actor_label is the name of the actor at the time.
--
-- alert_events gains incident_id (the Incident the Alert belongs to) and
-- source_name (the rule's name when the Alert triggered). A rule's Alerts
-- survive its deletion: rule_id becomes ON DELETE SET NULL so past
-- Incidents keep their Alerts, and a threshold event may have no rule.
--
-- Every existing rule-sourced event becomes an Alert with its own Incident,
-- in the matching state, Severity medium and no Evidence. Health-check and
-- uptime events are not touched. The backfill only reads events without an
-- incident_id and the Incident ids derive from the event id, so running it
-- again changes nothing.

-- +goose Up
CREATE TABLE IF NOT EXISTS incident_refs (
    project_id uuid    PRIMARY KEY REFERENCES projects (id),
    last_ref   integer NOT NULL DEFAULT 0 CHECK (last_ref >= 0)
);

CREATE TABLE IF NOT EXISTS incidents (
    id                  uuid PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id),
    ref                 integer     NOT NULL CHECK (ref > 0),
    environment         text        NOT NULL CHECK (length(environment) BETWEEN 1 AND 64),
    app_ids             uuid[]      NOT NULL DEFAULT '{}',
    title               text        NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
    title_edited        boolean     NOT NULL DEFAULT false,
    state               text        NOT NULL DEFAULT 'open'
                                    CHECK (state IN ('open', 'acknowledged', 'resolved')),
    severity            text        NOT NULL DEFAULT 'medium'
                                    CHECK (severity IN ('critical', 'high', 'medium', 'low')),
    severity_overridden boolean     NOT NULL DEFAULT false,
    cause_key           text        NOT NULL,
    started_at          timestamptz NOT NULL,
    resolved_at         timestamptz,
    last_alert_at       timestamptz NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT incidents_ref UNIQUE (project_id, ref),
    CONSTRAINT incidents_resolved CHECK ((state = 'resolved') = (resolved_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS incidents_unresolved
    ON incidents (project_id, environment) WHERE state <> 'resolved';
CREATE INDEX IF NOT EXISTS incidents_started ON incidents (project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS incident_timeline (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    incident_id   uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    at            timestamptz NOT NULL DEFAULT now(),
    kind          text        NOT NULL,
    actor_kind    text        NOT NULL CHECK (actor_kind IN
                  ('user', 'system', 'detector', 'rule', 'health_check', 'uptime')),
    actor_user_id uuid        REFERENCES users (id) ON DELETE SET NULL,
    actor_label   text        NOT NULL DEFAULT '',
    payload       jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX IF NOT EXISTS incident_timeline_incident ON incident_timeline (incident_id, id);

ALTER TABLE alert_events
    ADD COLUMN IF NOT EXISTS incident_id uuid REFERENCES incidents (id),
    ADD COLUMN IF NOT EXISTS source_name text NOT NULL DEFAULT '',
    DROP CONSTRAINT IF EXISTS alert_events_rule_id_fkey,
    ADD CONSTRAINT alert_events_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES alert_rules (id) ON DELETE SET NULL,
    DROP CONSTRAINT IF EXISTS alert_events_kind_scope,
    ADD CONSTRAINT alert_events_kind_scope CHECK (CASE kind
        WHEN 'threshold' THEN health_check_id IS NULL
        WHEN 'uptime' THEN rule_id IS NULL AND health_check_id IS NULL
            AND monitor_app_id IS NOT NULL AND monitor_environment IS NOT NULL
        ELSE rule_id IS NULL AND monitor_app_id IS NULL AND health_check_id IS NOT NULL END);
CREATE INDEX IF NOT EXISTS alert_events_incident ON alert_events (incident_id);

-- One Incident per existing rule-sourced event.
INSERT INTO incidents (id, project_id, ref, environment, app_ids, title, state, severity, cause_key,
                       started_at, resolved_at, last_alert_at, created_at, updated_at)
SELECT md5('incident:' || e.id)::uuid, r.project_id,
       coalesce(rf.last_ref, 0) + row_number() OVER (PARTITION BY r.project_id ORDER BY e.started_at, e.id),
       r.environment, ARRAY[r.app_id],
       left(r.name || ' on ' || a.name || ' · ' || r.environment, 256),
       CASE e.state WHEN 'resolved' THEN 'resolved' ELSE 'open' END, 'medium',
       'src:rule:' || r.id || ':' || r.app_id || ':' || r.environment || ':',
       e.started_at, e.ended_at, e.started_at, e.started_at, coalesce(e.ended_at, e.started_at)
FROM alert_events e
JOIN alert_rules r ON r.id = e.rule_id
JOIN apps a ON a.id = r.app_id
LEFT JOIN incident_refs rf ON rf.project_id = r.project_id
WHERE e.kind = 'threshold' AND e.incident_id IS NULL
ON CONFLICT (id) DO NOTHING;

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, actor_label)
SELECT md5('incident:' || e.id)::uuid, e.started_at, 'opened', 'rule', r.name
FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id
WHERE e.kind = 'threshold' AND e.incident_id IS NULL;

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, actor_label, payload)
SELECT md5('incident:' || e.id)::uuid, e.started_at, 'alert_joined', 'rule', r.name,
       jsonb_build_object('alert_id', e.id, 'source', jsonb_build_object('kind', 'rule', 'id', r.id, 'name', r.name))
FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id
WHERE e.kind = 'threshold' AND e.incident_id IS NULL;

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, actor_label, payload)
SELECT md5('incident:' || e.id)::uuid, e.ended_at, 'alert_resolved', 'rule', r.name,
       jsonb_build_object('alert_id', e.id, 'source', jsonb_build_object('kind', 'rule', 'id', r.id, 'name', r.name))
FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id
WHERE e.kind = 'threshold' AND e.incident_id IS NULL AND e.state = 'resolved';

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind)
SELECT md5('incident:' || e.id)::uuid, e.ended_at, 'resolved', 'system'
FROM alert_events e
WHERE e.kind = 'threshold' AND e.incident_id IS NULL AND e.rule_id IS NOT NULL AND e.state = 'resolved';

UPDATE alert_events e
SET incident_id = md5('incident:' || e.id)::uuid, source_name = r.name
FROM alert_rules r
WHERE r.id = e.rule_id AND e.kind = 'threshold' AND e.incident_id IS NULL;

INSERT INTO incident_refs (project_id, last_ref)
SELECT project_id, max(ref) FROM incidents GROUP BY project_id
ON CONFLICT (project_id) DO UPDATE SET last_ref = greatest(incident_refs.last_ref, EXCLUDED.last_ref);

-- +goose Down
DELETE FROM alert_events WHERE kind = 'threshold' AND rule_id IS NULL;
DROP INDEX IF EXISTS alert_events_incident;
ALTER TABLE alert_events
    DROP CONSTRAINT IF EXISTS alert_events_kind_scope,
    ADD CONSTRAINT alert_events_kind_scope CHECK (CASE kind
        WHEN 'threshold' THEN rule_id IS NOT NULL AND health_check_id IS NULL
        WHEN 'uptime' THEN rule_id IS NULL AND health_check_id IS NULL
            AND monitor_app_id IS NOT NULL AND monitor_environment IS NOT NULL
        ELSE rule_id IS NULL AND monitor_app_id IS NULL AND health_check_id IS NOT NULL END),
    DROP CONSTRAINT IF EXISTS alert_events_rule_id_fkey,
    ADD CONSTRAINT alert_events_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES alert_rules (id) ON DELETE CASCADE,
    DROP COLUMN IF EXISTS source_name,
    DROP COLUMN IF EXISTS incident_id;
DROP TABLE IF EXISTS incident_timeline;
DROP TABLE IF EXISTS incidents;
DROP TABLE IF EXISTS incident_refs;
