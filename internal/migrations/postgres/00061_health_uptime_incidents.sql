-- Health checks and uptime monitors in Incidents (ADR 0012, 0015): their
-- events are Alerts like a rule's, so each opens an Incident.
--
-- Every existing health-check and uptime event becomes an Alert with its own
-- Incident, in the matching state, Severity medium and no Evidence, exactly
-- as 00054 did for rule events. A health check's Incident is titled after
-- its URL without scheme and query; an uptime monitor's "No heartbeats".
-- cause_key is "src:<kind>:<source id>:<app>:<env>:" where the source id is
-- the check's id, or the app's id for an uptime monitor (one per app and
-- environment). The backfill only reads events without an incident_id and
-- the Incident ids derive from the event id, so running it again changes
-- nothing.

-- +goose Up
CREATE TEMP TABLE alert_incident_sources ON COMMIT DROP AS
SELECT e.id AS event_id, a.project_id, a.id AS app_id, a.name AS app_name,
       CASE e.kind WHEN 'health_check' THEN h.environment ELSE e.monitor_environment END AS environment,
       e.kind,
       CASE e.kind WHEN 'health_check' THEN h.id ELSE a.id END AS source_id,
       CASE e.kind WHEN 'health_check' THEN regexp_replace(regexp_replace(h.url, '^https?://', ''), '[?#].*$', '')
                   ELSE 'No heartbeats' END AS source_name,
       e.state, e.started_at, e.ended_at
FROM alert_events e
LEFT JOIN health_checks h ON h.id = e.health_check_id
JOIN apps a ON a.id = CASE e.kind WHEN 'health_check' THEN h.app_id ELSE e.monitor_app_id END
WHERE e.kind IN ('health_check', 'uptime') AND e.incident_id IS NULL;

INSERT INTO incidents (id, project_id, ref, environment, app_ids, title, state, severity, cause_key,
                       started_at, resolved_at, last_alert_at, created_at, updated_at)
SELECT md5('incident:' || s.event_id)::uuid, s.project_id,
       coalesce(rf.last_ref, 0) + row_number() OVER (PARTITION BY s.project_id ORDER BY s.started_at, s.event_id),
       s.environment, ARRAY[s.app_id],
       left(s.source_name || ' on ' || s.app_name || ' · ' || s.environment, 256),
       CASE s.state WHEN 'resolved' THEN 'resolved' ELSE 'open' END, 'medium',
       'src:' || s.kind || ':' || s.source_id || ':' || s.app_id || ':' || s.environment || ':',
       s.started_at, s.ended_at, s.started_at, s.started_at, coalesce(s.ended_at, s.started_at)
FROM alert_incident_sources s
LEFT JOIN incident_refs rf ON rf.project_id = s.project_id
ON CONFLICT (id) DO NOTHING;

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, actor_label)
SELECT md5('incident:' || s.event_id)::uuid, s.started_at, 'opened', s.kind, s.source_name
FROM alert_incident_sources s;

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, actor_label, payload)
SELECT md5('incident:' || s.event_id)::uuid, s.started_at, 'alert_joined', s.kind, s.source_name,
       jsonb_build_object('alert_id', s.event_id, 'source',
                          jsonb_build_object('kind', s.kind, 'id', s.source_id, 'name', s.source_name))
FROM alert_incident_sources s;

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, actor_label, payload)
SELECT md5('incident:' || s.event_id)::uuid, s.ended_at, 'alert_resolved', s.kind, s.source_name,
       jsonb_build_object('alert_id', s.event_id, 'source',
                          jsonb_build_object('kind', s.kind, 'id', s.source_id, 'name', s.source_name))
FROM alert_incident_sources s
WHERE s.state = 'resolved';

INSERT INTO incident_timeline (incident_id, at, kind, actor_kind)
SELECT md5('incident:' || s.event_id)::uuid, s.ended_at, 'resolved', 'system'
FROM alert_incident_sources s
WHERE s.state = 'resolved';

UPDATE alert_events e
SET incident_id = md5('incident:' || e.id)::uuid, source_name = s.source_name
FROM alert_incident_sources s
WHERE s.event_id = e.id;

INSERT INTO incident_refs (project_id, last_ref)
SELECT project_id, max(ref) FROM incidents GROUP BY project_id
ON CONFLICT (project_id) DO UPDATE SET last_ref = greatest(incident_refs.last_ref, EXCLUDED.last_ref);

-- +goose Down
UPDATE alert_events SET incident_id = NULL, source_name = ''
WHERE kind IN ('health_check', 'uptime');
DELETE FROM incidents
WHERE cause_key LIKE 'src:health_check:%' OR cause_key LIKE 'src:uptime:%';
UPDATE incident_refs r
SET last_ref = coalesce((SELECT max(i.ref) FROM incidents i WHERE i.project_id = r.project_id), 0);
