-- Incidents (ADR 0012, 0015): what a person responds to. Alerts (alert_events)
-- join an Incident through alert_events.incident_id; the Timeline is
-- append-only, so only INSERT and SELECT are defined for it.

-- name: NextIncidentRef :one
-- The next reference number of a project. Run in the transaction that opens
-- the Incident: concurrent openings of one project queue on the counter row.
INSERT INTO incident_refs (project_id, last_ref)
VALUES (@project_id, 1)
ON CONFLICT (project_id) DO UPDATE SET last_ref = incident_refs.last_ref + 1
RETURNING last_ref;

-- name: CreateIncident :one
INSERT INTO incidents (id, project_id, ref, environment, app_ids, title, severity, cause_key,
                       started_at, last_alert_at, recurrence_of, signal, alert_keys)
VALUES (@id, @project_id, @ref, @environment, @app_ids, @title, 'medium', @cause_key,
        @started_at, @started_at, sqlc.narg(recurrence_of), @signal, ARRAY[@cause_key::text])
RETURNING *;

-- name: LockIncidentGrouping :exec
-- Serialises the Alerts that group in one project, environment and app: run
-- first in the transaction that places an Alert.
SELECT pg_advisory_xact_lock(hashtextextended(@key::text, 0));

-- name: FindJoinableIncident :one
-- The unresolved Incident of this project, environment and app that an Alert
-- joins: it started or had an Alert trigger since @since and is about the
-- same signal (either '' matches any), or has held an Alert of the same cause
-- (its own cause_key or any of alert_keys), or an Alert's
-- Fingerprint (when it has one) is the Incident's Cause or one of its Related
-- issues, however long ago and on whatever endpoint.
-- The same cause first, then the same Fingerprint, then the latest. Returns
-- pgx.ErrNoRows when there is none.
SELECT * FROM incidents
WHERE project_id = @project_id AND environment = @environment
  AND app_ids = ARRAY[@app_id::uuid] AND state <> 'resolved'
  AND (((started_at >= @since::timestamptz OR last_alert_at >= @since::timestamptz)
         AND (@signal::text = '' OR signal = '' OR signal = @signal::text))
       OR cause_key = @cause_key::text OR @cause_key::text = ANY(alert_keys)
       OR (@fingerprint::text <> '' AND (cause_fingerprint = @fingerprint::text OR EXISTS (
             SELECT 1 FROM incident_related_issues r WHERE r.incident_id = incidents.id AND r.fingerprint = @fingerprint::text))))
ORDER BY (cause_key = @cause_key::text OR @cause_key::text = ANY(alert_keys)) DESC,
         (@fingerprint::text <> '' AND (cause_fingerprint = @fingerprint::text OR EXISTS (
             SELECT 1 FROM incident_related_issues r WHERE r.incident_id = incidents.id AND r.fingerprint = @fingerprint::text))) DESC,
         last_alert_at DESC, id
LIMIT 1
FOR UPDATE;

-- name: FindReopenableIncident :one
-- The latest Incident of this project, environment and app with this cause or
-- that held an Alert of it (or, for an Alert with a Fingerprint, whose Cause is
-- that Fingerprint) that resolved at or after @since. Returns pgx.ErrNoRows
-- when there is none.
SELECT * FROM incidents
WHERE project_id = @project_id AND environment = @environment
  AND app_ids = ARRAY[@app_id::uuid] AND state = 'resolved'
  AND (cause_key = @cause_key OR @cause_key::text = ANY(alert_keys) OR (@fingerprint::text <> '' AND cause_fingerprint = @fingerprint::text))
  AND resolved_at >= @since::timestamptz
ORDER BY resolved_at DESC, id
LIMIT 1
FOR UPDATE;

-- name: FindRecurrenceOrigin :one
-- The latest resolved Incident of this project, environment and app with this
-- cause or that held an Alert of it, or whose Cause is the Alert's
-- Fingerprint: what a new Incident is a Recurrence of. Returns pgx.ErrNoRows
-- when there is none.
SELECT * FROM incidents
WHERE project_id = @project_id AND environment = @environment
  AND app_ids = ARRAY[@app_id::uuid] AND state = 'resolved'
  AND (cause_key = @cause_key OR @cause_key::text = ANY(alert_keys) OR (@fingerprint::text <> '' AND cause_fingerprint = @fingerprint::text))
ORDER BY resolved_at DESC, id
LIMIT 1;

-- name: JoinIncident :one
-- An Alert joins the Incident: it fires, so the Incident is no longer clear,
-- and the Incident now holds an Alert of the Alert's cause.
UPDATE incidents
SET last_alert_at = greatest(last_alert_at, @at::timestamptz), clear_since = NULL, updated_at = now(),
    alert_keys = CASE WHEN @alert_key::text = ANY(alert_keys) THEN alert_keys ELSE array_append(alert_keys, @alert_key::text) END
WHERE id = @id
RETURNING *;

-- name: ReopenIncidentForAlert :one
-- The same cause fires again after the Incident resolved. A quiet Incident
-- stays quiet: it is flapping, which is what a person quieted it for.
UPDATE incidents
SET state = 'open', resolved_at = NULL, clear_since = NULL, resolve_on_deploy_since = NULL, reopen_count = reopen_count + 1,
    last_alert_at = greatest(last_alert_at, @at::timestamptz), updated_at = now(),
    alert_keys = CASE WHEN @alert_key::text = ANY(alert_keys) THEN alert_keys ELSE array_append(alert_keys, @alert_key::text) END
WHERE id = @id AND state = 'resolved'
RETURNING *;

-- name: SetIncidentClearSince :exec
-- Records when the last Alert of an unresolved Incident cleared.
UPDATE incidents
SET clear_since = @clear_since::timestamptz, updated_at = now()
WHERE id = @id AND state <> 'resolved';

-- name: ResolveQuietIncidents :many
-- Resolves the unresolved Incidents that have had no firing Alert since
-- @clear_before.
UPDATE incidents i
SET state = 'resolved', resolved_at = @resolved_at::timestamptz, clear_since = NULL, resolve_on_deploy_since = NULL, updated_at = now()
WHERE i.state <> 'resolved' AND i.clear_since <= @clear_before::timestamptz
  AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.incident_id = i.id AND e.state = 'triggered')
RETURNING *;

-- name: GetIncidentLink :one
-- An Incident's id and number: what a link to it needs.
SELECT id, ref FROM incidents WHERE id = @id;

-- name: ListIncidentRecurrences :many
-- The Incidents that are Recurrences of this one, oldest first.
SELECT id, ref FROM incidents
WHERE recurrence_of = @id
ORDER BY started_at, id;

-- name: ResolveIncident :one
-- Resolves an unresolved Incident. Returns pgx.ErrNoRows when it already is.
UPDATE incidents
SET state       = 'resolved',
    resolved_at = @resolved_at::timestamptz,
    resolve_on_deploy_since = NULL,
    updated_at  = now()
WHERE id = @id AND state <> 'resolved'
RETURNING *;

-- name: AddIncidentTimelineEntry :one
INSERT INTO incident_timeline (incident_id, at, kind, actor_kind, actor_user_id, actor_label, payload)
VALUES (@incident_id, @at, @kind, @actor_kind, sqlc.narg(actor_user_id), @actor_label, @payload)
RETURNING *;

-- name: AcknowledgeIncident :one
-- Acknowledges an open Incident. Returns pgx.ErrNoRows when it is not open.
UPDATE incidents
SET state = 'acknowledged', updated_at = now()
WHERE id = @id AND state = 'open'
RETURNING *;

-- name: ReopenIncident :one
-- Reopens a resolved Incident by hand, which ends its quiet: a person
-- reopening it makes it news. Returns pgx.ErrNoRows when it is not resolved.
UPDATE incidents
SET state = 'open', resolved_at = NULL, clear_since = NULL, resolve_on_deploy_since = NULL, quiet = false, reopen_count = reopen_count + 1, updated_at = now()
WHERE id = @id AND state = 'resolved'
RETURNING *;

-- name: SetIncidentQuiet :one
-- Quiets an unresolved Incident's notifications until it gets worse, or ends
-- that. Returns pgx.ErrNoRows when it is resolved or already is as asked.
UPDATE incidents
SET quiet = @quiet, updated_at = now()
WHERE id = @id AND state <> 'resolved' AND quiet <> @quiet
RETURNING *;

-- name: GetIncidentQuiet :one
SELECT quiet FROM incidents WHERE id = @id;

-- name: RequestIncidentResolveOnDeploy :one
-- Asks an unresolved Incident to resolve itself when the next deploy of its
-- apps lands after @since. Returns pgx.ErrNoRows when it is resolved or
-- already asked.
UPDATE incidents
SET resolve_on_deploy_since = @since::timestamptz, updated_at = now()
WHERE id = @id AND state <> 'resolved' AND resolve_on_deploy_since IS NULL
RETURNING *;

-- name: CancelIncidentResolveOnDeploy :one
-- Withdraws the request. Returns pgx.ErrNoRows when the Incident is resolved
-- or nobody asked.
UPDATE incidents
SET resolve_on_deploy_since = NULL, updated_at = now()
WHERE id = @id AND state <> 'resolved' AND resolve_on_deploy_since IS NOT NULL
RETURNING *;

-- name: ListIncidentsDueDeployResolve :many
-- The unresolved Incidents that asked to resolve on a deploy and have one
-- since: the first deploy of one of their apps in their environment whose
-- time (reported_at, else first_seen) is after the request.
SELECT i.id, d.release, d.commit
FROM incidents i
JOIN LATERAL (
    SELECT dp.release, dp.commit FROM deploys dp
    WHERE dp.project_id = i.project_id AND dp.environment = i.environment AND dp.app_id = ANY(i.app_ids)
      AND coalesce(dp.reported_at, dp.first_seen) > i.resolve_on_deploy_since
    ORDER BY coalesce(dp.reported_at, dp.first_seen), dp.id
    LIMIT 1
) d ON true
WHERE i.state <> 'resolved' AND i.resolve_on_deploy_since IS NOT NULL
ORDER BY i.started_at, i.id
LIMIT 200;

-- name: SetIncidentAssignee :one
-- Assigns the Incident to a user, or to nobody when assignee_id is NULL.
UPDATE incidents
SET assignee_id = sqlc.narg(assignee_id), updated_at = now()
WHERE id = @id
RETURNING *;

-- name: SetIncidentTitle :one
-- A person's title: generated titles never replace it afterwards.
UPDATE incidents
SET title = @title, title_edited = true, updated_at = now()
WHERE id = @id
RETURNING *;

-- name: SetGeneratedIncidentTitle :one
-- Replaces a generated title. Returns pgx.ErrNoRows when a person edited it.
UPDATE incidents
SET title = @title, updated_at = now()
WHERE id = @id AND NOT title_edited
RETURNING *;

-- name: SetAlertEventIncident :exec
UPDATE alert_events
SET incident_id = @incident_id, source_name = @source_name
WHERE id = @id;

-- name: CountTriggeredIncidentAlerts :one
-- How many of an Incident's Alerts are still triggered.
SELECT count(*) FROM alert_events
WHERE incident_id = @incident_id AND state = 'triggered';

-- name: GetRuleIncidentScope :one
-- What an Incident opened by a rule's Alert is scoped to and named after.
-- Returns pgx.ErrNoRows when the rule was deleted.
SELECT r.project_id, r.app_id, r.environment, r.name AS rule_name, a.name AS app_name, r.metric
FROM alert_rules r
JOIN apps a ON a.id = r.app_id
WHERE r.id = @rule_id;

-- name: ListIncidents :many
-- A project's Incidents: unresolved first, then by Severity, then newest
-- first. The range keeps Incidents active in it (started by to, not resolved
-- before from). Pass the last row's sort key as the after_* cursor to page;
-- a NULL after_id starts from the top.
SELECT i.* FROM incidents i
WHERE i.project_id = @project_id
  AND (cardinality(@states::text[]) = 0 OR i.state = ANY(@states::text[]))
  AND (sqlc.narg(environment)::text IS NULL OR i.environment = sqlc.narg(environment)::text)
  AND (sqlc.narg(app_id)::uuid IS NULL OR sqlc.narg(app_id)::uuid = ANY(i.app_ids))
  AND (sqlc.narg(rule_id)::uuid IS NULL OR EXISTS (
        SELECT 1 FROM alert_events e WHERE e.incident_id = i.id AND e.rule_id = sqlc.narg(rule_id)::uuid))
  AND (sqlc.narg(range_from)::timestamptz IS NULL OR i.resolved_at IS NULL
       OR i.resolved_at >= sqlc.narg(range_from)::timestamptz)
  AND (sqlc.narg(range_to)::timestamptz IS NULL OR i.started_at <= sqlc.narg(range_to)::timestamptz)
  AND (sqlc.narg(after_id)::uuid IS NULL
       OR (i.state = 'resolved') > sqlc.narg(after_resolved)::boolean
       OR ((i.state = 'resolved') = sqlc.narg(after_resolved)::boolean
           AND array_position(ARRAY['critical', 'high', 'medium', 'low'], i.severity) > sqlc.narg(after_severity)::integer)
       OR ((i.state = 'resolved') = sqlc.narg(after_resolved)::boolean
           AND array_position(ARRAY['critical', 'high', 'medium', 'low'], i.severity) = sqlc.narg(after_severity)::integer
           AND (i.started_at, i.id) < (sqlc.narg(after_started_at)::timestamptz, sqlc.narg(after_id)::uuid)))
ORDER BY (i.state = 'resolved'),
         array_position(ARRAY['critical', 'high', 'medium', 'low'], i.severity),
         i.started_at DESC, i.id DESC
LIMIT @row_limit;

-- name: CountOpenIncidents :one
-- Unresolved Incidents of a project: the sidebar badge.
SELECT count(*) FROM incidents
WHERE project_id = @project_id AND state <> 'resolved';

-- name: GetIncidentByRef :one
-- One Incident of a project by its number. Returns pgx.ErrNoRows when the
-- project has none.
SELECT * FROM incidents
WHERE project_id = @project_id AND ref = @ref;

-- name: ListIncidentAlerts :many
-- An Incident's Alerts, oldest first, with the app of the rule, health
-- check or Detector that raised each (NULL once the rule is deleted).
SELECT e.id, e.kind, e.rule_id, e.health_check_id, e.monitor_app_id, e.detector, e.endpoint,
       e.app_id AS alert_app_id, e.baseline, e.source_name, e.state, e.value,
       e.started_at, e.ended_at, r.app_id AS rule_app_id, h.app_id AS check_app_id
FROM alert_events e
LEFT JOIN alert_rules r ON r.id = e.rule_id
LEFT JOIN health_checks h ON h.id = e.health_check_id
WHERE e.incident_id = @incident_id
ORDER BY e.started_at, e.id;

-- name: ListIncidentTimeline :many
-- An Incident's Timeline, oldest first.
SELECT * FROM incident_timeline
WHERE incident_id = @incident_id
ORDER BY id;

-- name: GetIncidentNotification :one
-- What a notification about an Incident says: the Incident, its project's
-- slug, and the channels it goes to: the notification channels of the rules
-- of its Alerts, which still exist, plus every channel of the project when
-- an Alert is a health check's, an uptime monitor's or a Detector's (they have no rule).
-- Returns pgx.ErrNoRows when the Incident is gone.
SELECT i.id, i.project_id, i.ref, i.title, i.state, i.severity, i.environment, i.app_ids,
       i.started_at, i.resolved_at, i.updated_at, p.slug AS project_slug,
       i.affected_consumers, i.anonymous_share, i.endpoint_count, i.peak_failing_share, i.breakdowns,
       ARRAY(SELECT DISTINCT ch.c FROM (
                 SELECT unnest(r.channel_ids) AS c FROM alert_events e
                 JOIN alert_rules r ON r.id = e.rule_id
                 WHERE e.incident_id = i.id
                 UNION ALL
                 SELECT n.id FROM notification_channels n
                 WHERE n.project_id = i.project_id
                   AND EXISTS (SELECT 1 FROM alert_events e WHERE e.incident_id = i.id AND e.kind <> 'threshold')
             ) ch ORDER BY ch.c)::uuid[] AS channel_ids
FROM incidents i
JOIN projects p ON p.id = i.project_id
WHERE i.id = @id;

-- name: GetIncidentEnvironmentNotifies :one
-- Whether an Incident's environment is notified: it is production, or its
-- incident notification switch is on. An environment the project does not
-- list counts as production.
SELECT (e.name IS NULL OR e.is_production OR e.incident_notifications)::boolean AS notifies
FROM incidents i
LEFT JOIN environments e ON e.project_id = i.project_id AND e.name = i.environment
WHERE i.id = @id;

-- name: ListAppNames :many
-- The names of a project's apps among ids.
SELECT id, name FROM apps
WHERE project_id = @project_id AND id = ANY(@ids::uuid[]);

-- name: ListWorstOpenIncidentSeverityByApp :many
-- The worst Severity of each app's unresolved (open or acknowledged) Incidents,
-- in one environment or in all of them when it is NULL.
SELECT a::uuid AS app_id,
       (ARRAY['critical', 'high', 'medium', 'low'])[min(array_position(ARRAY['critical', 'high', 'medium', 'low'], i.severity))]::text AS severity
FROM incidents i, unnest(i.app_ids) AS a
WHERE i.project_id = @project_id
  AND i.state <> 'resolved'
  AND (sqlc.narg(environment)::text IS NULL OR i.environment = sqlc.narg(environment)::text)
GROUP BY a;

-- name: ListIncidentsDueImpact :many
-- The Incidents whose Impact summary needs computing: unresolved ones never
-- computed or last computed at or before stale_before, and resolved ones not
-- yet computed since they resolved.
SELECT id, project_id, environment, app_ids, started_at, resolved_at
FROM incidents
WHERE NOT impact_final
  AND (state = 'resolved' OR impact_at IS NULL OR impact_at <= @stale_before::timestamptz)
ORDER BY started_at
LIMIT 200;

-- name: ListIncidentRuleCriteria :many
-- What the rules that raised an Incident's Alerts measure (rules since
-- deleted are gone).
SELECT DISTINCT r.metric, r.threshold
FROM alert_events e
JOIN alert_rules r ON r.id = e.rule_id
WHERE e.incident_id = @incident_id
ORDER BY r.metric, r.threshold;

-- name: ListServerCausedResponseFingerprints :many
-- The response Fingerprints of the 4xx Issues of the apps that count as server
-- failures: suggested or confirmed server-caused, never rejected.
SELECT DISTINCT fingerprint
FROM issues
WHERE project_id = @project_id AND app_id = ANY(@app_ids::uuid[])
  AND source = 'response' AND status_code < 500 AND server_caused IN ('suggested', 'confirmed')
ORDER BY fingerprint;

-- name: SetIncidentImpact :exec
-- Caches an Incident's Impact summary. A final summary is never replaced.
UPDATE incidents
SET affected_consumers = @affected_consumers,
    anonymous_share    = @anonymous_share,
    endpoint_count     = @endpoint_count,
    peak_failing_share = @peak_failing_share,
    failures           = @failures,
    failure_trend      = @failure_trend::bigint[],
    impact_at          = @impact_at::timestamptz,
    impact_final       = @final
WHERE id = @id AND NOT impact_final;

-- name: LockIncidentSeverity :one
-- An Incident's Severity state, locked until the transaction ends so two
-- evaluations or a person's change cannot interleave.
SELECT severity, severity_overridden, severity_notified_at, state, impact_at, quiet
FROM incidents
WHERE id = @id
FOR UPDATE;

-- name: SetIncidentSeverity :exec
UPDATE incidents
SET severity = @severity,
    severity_overridden = @overridden,
    severity_notified_at = @notified_at,
    updated_at = now()
WHERE id = @id;

-- name: ListIncidentsDueCause :many
-- The unresolved Incidents whose Cause was never looked for or last looked for
-- at or before stale_before.
SELECT id, project_id, environment, app_ids, started_at
FROM incidents
WHERE state <> 'resolved' AND (cause_at IS NULL OR cause_at <= @stale_before::timestamptz)
ORDER BY started_at
LIMIT 200;

-- name: LockIncidentCause :one
-- An Incident's Cause state, locked until the transaction ends so a refresh
-- and a person's choice cannot interleave.
SELECT project_id, app_ids, cause_fingerprint, cause_edited, endpoint_count
FROM incidents
WHERE id = @id
FOR UPDATE;

-- name: ListIssuesByFingerprints :many
-- The Issues of a project's apps with these Fingerprints.
SELECT id, app_id, fingerprint, title, source, status_code
FROM issues
WHERE project_id = @project_id AND fingerprint = ANY(@fingerprints::text[]) AND app_id = ANY(@app_ids::uuid[])
ORDER BY app_id, fingerprint;

-- name: GetIssueForCause :one
-- An Issue of the project: what a person picks as an Incident's Cause.
SELECT id, app_id, fingerprint, title, source, status_code
FROM issues
WHERE project_id = @project_id AND id = @id;

-- name: MarkIncidentCauseChecked :exec
UPDATE incidents SET cause_at = @at::timestamptz WHERE id = @id;

-- name: SetDetectedIncidentCause :exec
-- Sets the Cause the Fingerprint Breakdown found. A person's choice stays.
UPDATE incidents
SET cause_fingerprint = @fingerprint::text, cause_share = @share::float8, cause_at = @at::timestamptz, updated_at = now()
WHERE id = @id AND NOT cause_edited;

-- name: SetChosenIncidentCause :one
-- A person's Cause: no refresh replaces it.
UPDATE incidents
SET cause_fingerprint = @fingerprint::text, cause_share = NULL, cause_edited = true, cause_at = @at::timestamptz, updated_at = now()
WHERE id = @id
RETURNING *;

-- name: DeleteIncidentRelatedIssues :exec
DELETE FROM incident_related_issues WHERE incident_id = @incident_id;

-- name: AddIncidentRelatedIssue :exec
INSERT INTO incident_related_issues (incident_id, fingerprint, share)
VALUES (@incident_id, @fingerprint, @share)
ON CONFLICT (incident_id, fingerprint) DO UPDATE SET share = EXCLUDED.share;

-- name: GetIncidentCauseIssue :one
-- The Issue that is an Incident's Cause. Returns pgx.ErrNoRows when there is no Cause.
SELECT i.id, i.app_id, i.fingerprint, i.title, i.source, i.status_code
FROM incidents inc
JOIN issues i ON i.project_id = inc.project_id AND i.fingerprint = inc.cause_fingerprint AND i.app_id = ANY(inc.app_ids)
WHERE inc.id = @id
ORDER BY i.last_seen DESC, i.id
LIMIT 1;

-- name: ListIncidentCauseTitles :many
-- The title of the Issue that is each Incident's Cause, for the Incidents
-- that have one.
SELECT inc.id AS incident_id, i.title
FROM incidents inc
JOIN LATERAL (
    SELECT iss.title FROM issues iss
    WHERE iss.project_id = inc.project_id AND iss.fingerprint = inc.cause_fingerprint AND iss.app_id = ANY(inc.app_ids)
    ORDER BY iss.last_seen DESC, iss.id
    LIMIT 1
) i ON true
WHERE inc.id = ANY(@ids::uuid[]);

-- name: ListIncidentRelatedIssues :many
-- The Issues related to an Incident, the largest share first.
SELECT DISTINCT ON (r.fingerprint) i.id, i.app_id, i.fingerprint, i.title, i.source, i.status_code, r.share
FROM incident_related_issues r
JOIN incidents inc ON inc.id = r.incident_id
JOIN issues i ON i.project_id = inc.project_id AND i.fingerprint = r.fingerprint AND i.app_id = ANY(inc.app_ids)
WHERE r.incident_id = @incident_id AND r.fingerprint IS DISTINCT FROM inc.cause_fingerprint
ORDER BY r.fingerprint, i.last_seen DESC, i.id;

-- name: ListIssueIncidents :many
-- The Incidents an Issue caused or contributed to, newest first.
SELECT inc.id, inc.ref, inc.title, inc.state, inc.severity, inc.started_at,
       (inc.cause_fingerprint IS NOT DISTINCT FROM @fingerprint::text)::boolean AS is_cause
FROM incidents inc
WHERE inc.project_id = @project_id AND @app_id::uuid = ANY(inc.app_ids)
  AND (inc.cause_fingerprint = @fingerprint::text
       OR EXISTS (SELECT 1 FROM incident_related_issues r WHERE r.incident_id = inc.id AND r.fingerprint = @fingerprint::text))
ORDER BY inc.started_at DESC, inc.id
LIMIT 50;

-- name: IsIncidentEnvironmentProduction :one
-- Whether an Incident's environment is production; one the project does not
-- list counts as production.
SELECT (e.name IS NULL OR e.is_production)::boolean AS production
FROM incidents i
LEFT JOIN environments e ON e.project_id = i.project_id AND e.name = i.environment
WHERE i.id = @id;
