package query

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/releases"
)

// Incidents (ADR 0012, 0015): what a person responds to, grouping the Alerts
// of one project and environment. Everyone who can view the project (and its
// read key) reads them.

// The Incident operations' paths. The project is {project}, its slug, as
// authz.Guard reads it; {ref} is the Incident's number (42 for INC-42).
const (
	IncidentsPath          = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/incidents"
	IncidentsOpenCountPath = IncidentsPath + "/open-count"
	IncidentPath           = IncidentsPath + "/{ref}"
	IncidentImpactPath     = IncidentPath + "/impact"
	IncidentBreakdownsPath = IncidentPath + "/breakdowns"
	IncidentEvidencePath   = IncidentPath + "/evidence"
)

// IncidentApp is an app an Incident covers.
type IncidentApp struct {
	ID   string `json:"id" format:"uuid"`
	Name string `json:"name"`
}

// IncidentSummary is an Incident in the list.
type IncidentSummary struct {
	ID          string            `json:"id" format:"uuid"`
	Ref         int32             `json:"ref" doc:"The number in the project: 42 for INC-42."`
	Reference   string            `json:"reference" example:"INC-42"`
	Title       string            `json:"title"`
	State       string            `json:"state" enum:"open,acknowledged,resolved"`
	Severity    string            `json:"severity" enum:"critical,high,medium,low"`
	Environment string            `json:"environment"`
	Apps        []IncidentApp     `json:"apps"`
	StartedAt   time.Time         `json:"started_at"`
	ResolvedAt  *time.Time        `json:"resolved_at" required:"true" nullable:"true"`
	Muted       bool              `json:"muted" doc:"Opened while a Mute covered its Alert: recorded, but nothing was sent about it."`
	Quiet       bool              `json:"quiet" doc:"A person quieted its notifications until it gets worse: they are held back, also while it resolves and reopens on its own, until its Severity rises, a person unmutes it or a person reopens it."`
	Impact      *ImpactSummary    `json:"impact" required:"true" doc:"The cached Impact summary: refreshed every 5 minutes while the Incident is open and final once it resolves. Null until first computed."`
	LastAlertAt time.Time         `json:"last_alert_at" doc:"When an Alert last joined the Incident or changed in it."`
	ReopenCount int32             `json:"reopen_count" doc:"How many times the Incident reopened."`
	ClearSince  *time.Time        `json:"clear_since" required:"true" nullable:"true" doc:"When the last of its firing Alerts cleared; null while one fires and once resolved. It resolves on its own 10 minutes after this unless an Alert fires again."`
	Signal      string            `json:"signal" doc:"What the Alert that opened it was about: failure, latency, or empty for neither (traffic, resources) and for Incidents opened before this was recorded."`
	Assignee    *IncidentAssignee `json:"assignee" required:"true" doc:"The one project member the Incident is assigned to."`
}

// ImpactSummary is what an Incident caches of its Impact.
type ImpactSummary struct {
	AffectedConsumers int     `json:"affected_consumers" doc:"Identified Consumers that received a failed or degraded response."`
	AnonymousShare    float64 `json:"anonymous_share" minimum:"0" maximum:"1" doc:"The share of the failures that came from Anonymous traffic."`
	EndpointCount     int     `json:"endpoint_count" doc:"Endpoints that failed."`
	PeakFailingShare  float64 `json:"peak_failing_share" minimum:"0" maximum:"1" doc:"The highest share of one minute's requests that failed."`
	Failures          *int64  `json:"failures" required:"true" nullable:"true" doc:"Requests that failed or were degraded since the Incident started. Null until computed, which an Incident open since before this was cached stays until its next refresh."`
	FailureTrend      []int64 `json:"failure_trend" required:"true" nullable:"true" doc:"The failures over the Incident's window in at most 24 equal steps, oldest first; one step per minute when the window is under 24 minutes. Null until computed."`
}

// IncidentListItem is an Incident in the list: its summary and what its Cause
// is, which the detail gives in full as cause.
type IncidentListItem struct {
	IncidentSummary
	Cause *ListCause `json:"cause" required:"true" doc:"The Issue behind the failures, with the share of them it is behind; null when the Incident has none."`
}

// ListCause is the Cause of an Incident in the list.
type ListCause struct {
	Title string   `json:"title" doc:"The title of the Cause Issue."`
	Share *float64 `json:"share" required:"true" nullable:"true" minimum:"0" maximum:"1" doc:"The share of the Incident's failures the Issue is behind when last looked at; null for a Cause a person chose."`
}

// AlertSource is what raised an Alert.
type AlertSource struct {
	Kind     string  `json:"kind" enum:"rule,health_check,uptime,detector" doc:"What raised the Alert: an alert rule, a health check, an app environment's uptime monitor, or a Detector."`
	ID       *string `json:"id" required:"true" nullable:"true" format:"uuid" doc:"The rule or health check, or for an uptime monitor the app. Null once a rule is deleted, and for a Detector."`
	Detector *string `json:"detector" required:"true" nullable:"true" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release" doc:"The Detector's key; null unless the source is a Detector."`
	Name     string  `json:"name" doc:"The source's name when the Alert triggered."`
}

// AlertScope is where an Alert happened.
type AlertScope struct {
	AppID       *string `json:"app_id" required:"true" nullable:"true" format:"uuid"`
	Environment string  `json:"environment"`
	Endpoint    *string `json:"endpoint" required:"true" nullable:"true" doc:"The endpoint of a Detector's Alert; null for the whole app."`
}

// IncidentAlert is one source's breach inside an Incident.
type IncidentAlert struct {
	ID        string      `json:"id" format:"uuid"`
	Source    AlertSource `json:"source"`
	Scope     AlertScope  `json:"scope"`
	State     string      `json:"state" enum:"triggered,resolved"`
	Value     float64     `json:"value" doc:"The value that triggered the Alert."`
	Baseline  *float64    `json:"baseline" required:"true" nullable:"true" doc:"What the value is judged against: a Detector's target. Null for a rule."`
	StartedAt time.Time   `json:"started_at"`
	EndedAt   *time.Time  `json:"ended_at" required:"true" nullable:"true"`
}

// TimelineActor is who or what did something to an Incident.
type TimelineActor struct {
	Kind   string  `json:"kind" enum:"user,system,detector,rule,health_check,uptime"`
	UserID *string `json:"user_id" required:"true" nullable:"true" format:"uuid"`
	Label  string  `json:"label" doc:"The actor's name at the time."`
}

// TimelineEntry is one thing that happened to an Incident.
type TimelineEntry struct {
	ID      int64          `json:"id"`
	At      time.Time      `json:"at"`
	Kind    string         `json:"kind" doc:"opened, alert_joined, alert_resolved, resolved, acknowledged, cause_changed (a person chose the Cause; payload fingerprint, title and previous_fingerprint), reopened (also when the same cause fires again within 30 minutes of resolution), quieted and quiet_ended (a person quieted the Incident's notifications until it gets worse, or ended it; a Severity rise ends it with the system as actor and payload severity), assigned, commented, title_edited, link_added and link_removed (payload link_id, provider, url, title), notification_sent, notification_failed (a delivery to one channel, payload channel_id, channel_name, channel_type, notification and, for a failure, error) not_notified (payload reason non_production or quiet, and notification) mute_active (the Incident opened while a Mute covered it; payload mute_id and ends_at), release_faulty (the bad-release check judged the release it is blamed on faulty; payload release_id, version, previous_version, requests and reasons) or release_recovered (a later check no longer judged it faulty; payload release_id, version and verdict)."`
	Actor   TimelineActor  `json:"actor"`
	Payload map[string]any `json:"payload" doc:"What the entry says; its shape depends on kind."`
}

// IncidentAssignee is the project member an Incident is assigned to.
type IncidentAssignee struct {
	UserID string `json:"user_id" format:"uuid"`
	Name   string `json:"name" doc:"The member's name, or their email when they have none."`
}

// IncidentLink points at another Incident of the project.
type IncidentLink struct {
	ID        string `json:"id" format:"uuid"`
	Ref       int32  `json:"ref"`
	Reference string `json:"reference" example:"INC-42"`
}

// IncidentIssue is an Issue that explains an Incident.
type IncidentIssue struct {
	ID          string   `json:"id" format:"uuid" doc:"The Issue's id."`
	AppID       string   `json:"app_id" format:"uuid"`
	Fingerprint string   `json:"fingerprint" doc:"16 hex digits grouping the occurrences."`
	Title       string   `json:"title"`
	Source      string   `json:"source" enum:"exception,response" doc:"What raised the Issue."`
	StatusCode  *uint16  `json:"status_code" required:"true" nullable:"true" doc:"The status of the responses, for a response Issue."`
	Share       *float64 `json:"share" required:"true" nullable:"true" minimum:"0" maximum:"1" doc:"The share of the Incident's failures the Issue is behind when last looked at; null for a Cause a person chose."`
}

// IncidentCause is the Issue that explains an Incident.
type IncidentCause struct {
	IncidentIssue
	Edited bool `json:"edited" doc:"True when a person chose the Cause: no refresh replaces it."`
}

// IncidentRelease is the release an Incident is blamed on, with what the
// bad-release check found.
type IncidentRelease struct {
	ID            string            `json:"id" format:"uuid" doc:"Release id, for GET /api/v1/releases/{id}."`
	Version       string            `json:"version"`
	AppID         *string           `json:"app_id" required:"true" nullable:"true" format:"uuid"`
	Environment   string            `json:"environment"`
	FirstSeen     time.Time         `json:"first_seen" doc:"When the release was first seen in the Incident's environment."`
	FirstDeployAt *time.Time        `json:"first_deploy_at" required:"true" nullable:"true" doc:"Its first deploy there; null when no deploy was reported."`
	MinutesAfter  int               `json:"minutes_after" doc:"Whole minutes from its first deploy there (else first seen) to the Incident's start; 0 when the Incident started first."`
	Previous      *ReleaseRef       `json:"previous" required:"true" doc:"The release it was compared with; null when unknown."`
	Requests      uint64            `json:"requests" doc:"The requests each side was compared over."`
	Reasons       []releases.Reason `json:"reasons" doc:"What made the check judge it faulty, as in get-release-health."`
	CheckedAt     *time.Time        `json:"checked_at" required:"true" nullable:"true" doc:"When the check judged it faulty; null when that check is gone."`
}

// IncidentDetail is one Incident with its Alerts and Timeline.
type IncidentDetail struct {
	IncidentSummary
	Cause           *IncidentCause             `json:"cause" required:"true" doc:"The Issue behind at least half of the failing requests, looked for when the Incident opens and every 5 minutes while it is unresolved, or the one a person chose. Null when there is none."`
	Release         *IncidentRelease           `json:"release" required:"true" doc:"The release the Incident is blamed on: set when the bad-release check judged a release faulty and its Alert opened or joined the Incident. Null otherwise."`
	RelatedIssues   []IncidentIssue            `json:"related_issues" doc:"The Issues behind 10 to 50% of the failures, the largest share first."`
	Suspect         *Suspect                   `json:"suspect" required:"true" doc:"The suspect commit of the Cause Issue (see get-issue); null without a Cause or a suspect."`
	RecurrenceOf    *IncidentLink              `json:"recurrence_of" required:"true" doc:"The earlier Incident with the same cause that this one is a Recurrence of."`
	Recurrences     []IncidentLink             `json:"recurrences" doc:"The later Incidents that are Recurrences of this one, oldest first."`
	Alerts          []IncidentAlert            `json:"alerts" doc:"Oldest first."`
	Timeline        []TimelineEntry            `json:"timeline" doc:"Oldest first; the append-only record of the Incident."`
	Links           []ExternalLink             `json:"links" doc:"URLs people linked to the Incident, oldest first."`
	LinkedIncidents []incidents.LinkedIncident `json:"linked_incidents" doc:"The Incidents this one is linked to, in both directions, oldest link first. direction origin: the linked Incident is this one's likely origin; affects: this Incident is the linked one's likely origin."`
}

type listIncidentsInput struct {
	Project     string    `path:"project" maxLength:"63" doc:"Project slug."`
	State       []string  `query:"state,explode" enum:"open,acknowledged,resolved" maxItems:"3" doc:"Only Incidents in these states; omitted means every state."`
	Environment string    `query:"environment" maxLength:"64" doc:"Only Incidents of this environment."`
	App         string    `query:"app" format:"uuid" doc:"Only Incidents covering this app."`
	Rule        string    `query:"rule" format:"uuid" doc:"Only Incidents one of this alert rule's Alerts joined."`
	From        time.Time `query:"from" doc:"Incidents active at or after this time (RFC 3339): not resolved before it."`
	To          time.Time `query:"to" doc:"Incidents active before this time (RFC 3339): started by it."`
	Cursor      string    `query:"cursor" maxLength:"256" doc:"next_cursor of the previous page; omitted means the first page."`
	Limit       int       `query:"limit" minimum:"1" maximum:"100" default:"50"`
}

type incidentRefInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
}

// IngestHealthReader tells whether APILens's own ingest is in trouble for a
// project; *ingest.ValkeyStats satisfies it.
type IngestHealthReader interface {
	Degraded(ctx context.Context, projectID uuid.UUID, now time.Time) (bool, error)
}

// WithIngestHealth makes the Incidents list report whether ingest is
// degraded for the project; without it the list never does.
func (s *Service) WithIngestHealth(r IngestHealthReader) *Service {
	s.ingestHealth = r
	return s
}

type incidentsOutput struct {
	Body struct {
		Incidents      []IncidentListItem `json:"incidents" doc:"Unresolved first, then by Severity, then newest first."`
		NextCursor     string             `json:"next_cursor" doc:"Pass as cursor for the next page; empty on the last page."`
		IngestDegraded bool               `json:"ingest_degraded" doc:"True while APILens's own ingest is rejecting records or lagging for the project (the last few minutes). Traffic drop and uptime Alerts are held back then, and the Incidents page shows an \"APILens ingest degraded\" notice."`
	}
}

type incidentOutput struct{ Body IncidentDetail }

type openCountOutput struct {
	Body struct {
		Open int64 `json:"open" doc:"Incidents not yet resolved (open or acknowledged)."`
	}
}

func registerIncidents(api huma.API, s *Service, guard *authz.Guard) {
	readers := []map[string][]string{{authn.SchemeSession: {}}, {SchemeReadKey: {}}}
	guarded := []identity.ErrCode{identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable}
	op := func(id, path, summary, desc string) huma.Operation {
		return identity.Operation(api, huma.Operation{
			OperationID: id, Method: http.MethodGet, Path: path, Summary: summary, Tags: []string{server.TagProjects},
			Description: desc + " Open to a session that can view the project or to the project's read key.",
			Security:    readers, Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectView)},
		}, guarded...)
	}
	huma.Register(api, op("list-incidents", IncidentsPath, "List Incidents",
		"The project's Incidents, unresolved first, then by Severity, then newest first, with cursor pagination."), s.listIncidents)
	huma.Register(api, op("count-open-incidents", IncidentsOpenCountPath, "Count open Incidents",
		"How many of the project's Incidents are not yet resolved: the badge on the Incidents page."), s.countOpenIncidents)
	huma.Register(api, op("get-incident", IncidentPath, "Get an Incident",
		"One Incident with its Alerts and Timeline. A number the project has no Incident for answers 404."), s.getIncident)
	huma.Register(api, op("get-incident-impact", IncidentImpactPath, "Get an Incident's Impact",
		"Who and what the Incident hurt: its Affected consumers with their requests, failures and first and last affected time, the Anonymous traffic bucket with its share of the failures, the endpoints affected with their failing share and p95, and the peak failing share. Read from the raw requests of the Incident's window and scope."), s.getIncidentImpact)
	huma.Register(api, op("get-incident-breakdowns", IncidentBreakdownsPath, "Get an Incident's Breakdowns",
		"What changed: in each dimension (endpoint, status code, response message, Consumer, consumer group, release and app instance) the values ranked by their share of the Incident's failures compared with their share of Baseline traffic, so a value over-represented among the failures comes first and is highlighted. Cached with the Impact summary: refreshed every 5 minutes while the Incident is open and final once it resolves; not computed until the first refresh. A 4xx response message carries its server-caused state and what marks it server-caused (app_id, fingerprint)."), s.getIncidentBreakdowns)
	huma.Register(api, op("get-incident-evidence", IncidentEvidencePath, "Get an Incident's Evidence",
		"The whole Evidence bundle in one call: the Breakdowns, the first, latest and worst failing request with redacted payloads and headers, each sample's trace, the metric curve around the start and the end with the Alert bands, the Affected consumers and summaries of the linked Issues. Captured when the Incident opens and every 5 minutes while it is open, frozen when it resolves, and kept for 400 days after the raw telemetry expires. A reopened Incident captures into a new version; version selects an earlier one. Evidence is as redacted as live data, under the redaction policy current at capture (redaction_version)."), s.getIncidentEvidence)
	registerIncidentResponse(api, s, guard)
	registerExternalLinks(api, s, guard)
}

// incidentCursor is the sort key of the last Incident of a page.
type incidentCursor struct {
	resolved  bool
	severity  int32
	startedAt time.Time
	id        uuid.UUID
}

var severityRank = []string{"critical", "high", "medium", "low"}

func rankOf(severity string) int32 { return int32(slices.Index(severityRank, severity) + 1) }

func (c incidentCursor) encode() string {
	return base64.RawURLEncoding.EncodeToString([]byte(strings.Join([]string{
		strconv.FormatBool(c.resolved), strconv.Itoa(int(c.severity)), strconv.FormatInt(c.startedAt.UnixMicro(), 10), c.id.String(),
	}, ":")))
}

func decodeIncidentCursor(s string) (incidentCursor, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return incidentCursor{}, err
	}
	parts := strings.Split(string(raw), ":")
	if len(parts) != 4 {
		return incidentCursor{}, errors.New("malformed cursor")
	}
	resolved, err := strconv.ParseBool(parts[0])
	if err != nil {
		return incidentCursor{}, err
	}
	sev, err := strconv.ParseInt(parts[1], 10, 32)
	if err != nil {
		return incidentCursor{}, err
	}
	us, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return incidentCursor{}, err
	}
	id, err := uuid.Parse(parts[3])
	if err != nil {
		return incidentCursor{}, err
	}
	return incidentCursor{resolved: resolved, severity: int32(sev), startedAt: time.UnixMicro(us).UTC(), id: id}, nil
}

func (s *Service) listIncidents(ctx context.Context, in *listIncidentsInput) (*incidentsOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	limit := in.Limit
	if limit <= 0 {
		limit = 50
	}
	arg := db.ListIncidentsParams{ProjectID: project, States: in.State, RowLimit: int32(limit) + 1}
	if arg.States == nil {
		arg.States = []string{}
	}
	if in.Environment != "" {
		arg.Environment = &in.Environment
	}
	if in.App != "" {
		app, err := uuid.Parse(in.App)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("app must be an app id")
		}
		arg.AppID = &app
	}
	if in.Rule != "" {
		rule, err := uuid.Parse(in.Rule)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("rule must be a rule id")
		}
		arg.RuleID = &rule
	}
	if !in.From.IsZero() {
		from := in.From.UTC()
		arg.RangeFrom = &from
	}
	if !in.To.IsZero() {
		to := in.To.UTC()
		arg.RangeTo = &to
	}
	if in.Cursor != "" {
		c, err := decodeIncidentCursor(in.Cursor)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("invalid cursor; pass next_cursor of the previous page")
		}
		arg.AfterID, arg.AfterResolved, arg.AfterSeverity, arg.AfterStartedAt = &c.id, &c.resolved, &c.severity, &c.startedAt
	}
	rows, err := q.ListIncidents(ctx, arg)
	if err != nil {
		return nil, internalError("list incidents", err)
	}
	out := &incidentsOutput{}
	if s.ingestHealth != nil {
		degraded, err := s.ingestHealth.Degraded(ctx, project, s.now())
		if err != nil {
			slog.WarnContext(ctx, "query: ingest health unavailable", "project_id", project, "error", err)
		}
		out.Body.IngestDegraded = err == nil && degraded
	}
	if len(rows) > limit {
		rows = rows[:limit]
		last := rows[len(rows)-1]
		out.Body.NextCursor = incidentCursor{
			resolved: last.State == incidents.StateResolved, severity: rankOf(last.Severity), startedAt: last.StartedAt, id: last.ID,
		}.encode()
	}
	names, err := appNames(ctx, q, project, rows)
	if err != nil {
		return nil, err
	}
	assignees, err := assigneeNames(ctx, q, rows)
	if err != nil {
		return nil, err
	}
	causes, err := causeTitles(ctx, q, rows)
	if err != nil {
		return nil, err
	}
	out.Body.Incidents = make([]IncidentListItem, 0, len(rows))
	for _, r := range rows {
		out.Body.Incidents = append(out.Body.Incidents, IncidentListItem{IncidentSummary: incidentSummary(r, names, assignees), Cause: listCause(r, causes)})
	}
	return out, nil
}

// appNames reads the names of the apps the Incidents cover.
func appNames(ctx context.Context, q *db.Queries, project uuid.UUID, rows []db.Incident) (map[uuid.UUID]string, error) {
	var ids []uuid.UUID
	for _, r := range rows {
		ids = append(ids, r.AppIds...)
	}
	names := map[uuid.UUID]string{}
	if len(ids) == 0 {
		return names, nil
	}
	apps, err := q.ListAppNames(ctx, db.ListAppNamesParams{ProjectID: project, Ids: ids})
	if err != nil {
		return nil, internalError("list apps", err)
	}
	for _, a := range apps {
		names[a.ID] = a.Name
	}
	return names, nil
}

// causeTitles reads the titles of the Cause Issues of the Incidents in one query.
func causeTitles(ctx context.Context, q *db.Queries, rows []db.Incident) (map[uuid.UUID]string, error) {
	var ids []uuid.UUID
	for _, r := range rows {
		if r.CauseFingerprint != nil {
			ids = append(ids, r.ID)
		}
	}
	titles := map[uuid.UUID]string{}
	if len(ids) == 0 {
		return titles, nil
	}
	found, err := q.ListIncidentCauseTitles(ctx, ids)
	if err != nil {
		return nil, internalError("list incident causes", err)
	}
	for _, c := range found {
		titles[c.IncidentID] = c.Title
	}
	return titles, nil
}

func listCause(r db.Incident, titles map[uuid.UUID]string) *ListCause {
	title, ok := titles[r.ID]
	if !ok {
		return nil
	}
	return &ListCause{Title: title, Share: r.CauseShare}
}

func incidentSummary(r db.Incident, names map[uuid.UUID]string, assignees map[uuid.UUID]string) IncidentSummary {
	var impact *ImpactSummary
	if r.AffectedConsumers != nil && r.AnonymousShare != nil && r.EndpointCount != nil && r.PeakFailingShare != nil {
		impact = &ImpactSummary{
			AffectedConsumers: int(*r.AffectedConsumers), AnonymousShare: *r.AnonymousShare,
			EndpointCount: int(*r.EndpointCount), PeakFailingShare: *r.PeakFailingShare,
			Failures: r.Failures, FailureTrend: r.FailureTrend,
		}
	}
	apps := make([]IncidentApp, 0, len(r.AppIds))
	for _, id := range r.AppIds {
		if name, ok := names[id]; ok {
			apps = append(apps, IncidentApp{ID: id.String(), Name: name})
		}
	}
	return IncidentSummary{
		ID: r.ID.String(), Ref: r.Ref, Reference: incidents.Reference(r.Ref), Title: r.Title, State: r.State,
		Severity: r.Severity, Environment: r.Environment, Apps: apps, StartedAt: r.StartedAt.UTC(), ResolvedAt: utcPtr(r.ResolvedAt), Muted: r.Muted, Quiet: r.Quiet, Impact: impact,
		LastAlertAt: r.LastAlertAt.UTC(), ReopenCount: r.ReopenCount, Signal: r.Signal, ClearSince: utcPtr(r.ClearSince), Assignee: assigneeOf(r.AssigneeID, assignees),
	}
}

func assigneeOf(id *uuid.UUID, names map[uuid.UUID]string) *IncidentAssignee {
	if id == nil {
		return nil
	}
	return &IncidentAssignee{UserID: id.String(), Name: names[*id]}
}

// assigneeNames reads the display names of the members the Incidents are assigned to.
func assigneeNames(ctx context.Context, q *db.Queries, rows []db.Incident) (map[uuid.UUID]string, error) {
	names := map[uuid.UUID]string{}
	for _, r := range rows {
		if r.AssigneeID == nil {
			continue
		}
		if _, ok := names[*r.AssigneeID]; ok {
			continue
		}
		display, err := q.GetNotifyActor(ctx, *r.AssigneeID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, internalError("get assignee", err)
		}
		names[*r.AssigneeID] = display
	}
	return names, nil
}

func (s *Service) countOpenIncidents(ctx context.Context, _ *projectPathInput) (*openCountOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	n, err := q.CountOpenIncidents(ctx, project)
	if err != nil {
		return nil, internalError("count incidents", err)
	}
	out := &openCountOutput{}
	out.Body.Open = n
	return out, nil
}

func (s *Service) getIncident(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	inc, err := q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: project, Ref: in.Ref})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("incident not found")
	}
	if err != nil {
		return nil, internalError("get incident", err)
	}
	return s.withIncidentSuspect(ctx, project)(incidentDetail(ctx, q, s.alerts.pool, project, inc))
}

type incidentImpactOutput struct{ Body incidents.Impact }

func (s *Service) getIncidentImpact(ctx context.Context, in *incidentRefInput) (*incidentImpactOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	if s.ch == nil {
		return nil, huma.Error503ServiceUnavailable("request data unavailable")
	}
	inc, err := q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: project, Ref: in.Ref})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("incident not found")
	}
	if err != nil {
		return nil, internalError("get incident", err)
	}
	failure, err := incidents.FailureForIncident(ctx, q, inc.ID, project, inc.AppIds)
	if err != nil {
		return nil, internalError("incident failures", err)
	}
	to := s.now().UTC()
	if inc.ResolvedAt != nil {
		to = inc.ResolvedAt.UTC()
	}
	impact, err := incidents.NewReader(s.ch).Compute(ctx, incidents.Scope{
		ProjectID: project, Environment: inc.Environment, AppIDs: inc.AppIds, From: inc.StartedAt, To: to,
		Failure: failure,
	})
	if err != nil {
		return nil, internalError("compute incident impact", err)
	}
	return &incidentImpactOutput{Body: impact}, nil
}

type incidentEvidenceInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Version int    `query:"version" minimum:"0" doc:"The Evidence version to read; 0 or absent is the latest."`
}

type incidentEvidenceOutput struct{ Body incidents.EvidenceView }

func (s *Service) getIncidentEvidence(ctx context.Context, in *incidentEvidenceInput) (*incidentEvidenceOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	inc, err := q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: project, Ref: in.Ref})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("incident not found")
	}
	if err != nil {
		return nil, internalError("get incident", err)
	}
	view, err := incidents.LoadEvidence(ctx, s.alerts.pool, inc.ID, in.Version)
	if errors.Is(err, incidents.ErrNoEvidenceVersion) {
		return nil, huma.Error404NotFound("evidence version not found")
	}
	if err != nil {
		return nil, internalError("load incident evidence", err)
	}
	return &incidentEvidenceOutput{Body: view}, nil
}

type incidentBreakdownsOutput struct{ Body incidents.BreakdownsView }

func (s *Service) getIncidentBreakdowns(ctx context.Context, in *incidentRefInput) (*incidentBreakdownsOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	inc, err := q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: project, Ref: in.Ref})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("incident not found")
	}
	if err != nil {
		return nil, internalError("get incident", err)
	}
	cached, err := incidents.LoadBreakdowns(ctx, s.alerts.pool, inc.ID)
	if err != nil {
		return nil, internalError("load incident breakdowns", err)
	}
	out := &incidentBreakdownsOutput{Body: incidents.BreakdownsView{Dimensions: []incidents.BreakdownDimension{}}}
	if cached == nil {
		return out, nil
	}
	out.Body = incidents.BreakdownsView{Computed: true, Dimensions: cached.Dimensions}
	if err := overlayServerCaused(ctx, s.alerts.pool, project, out.Body.Dimensions); err != nil {
		return nil, internalError("read server-caused state", err)
	}
	return out, nil
}

// overlayServerCaused sets the current server-caused state, which a person may
// have changed since the Breakdowns were cached, on the response messages.
func overlayServerCaused(ctx context.Context, pool db.DBTX, project uuid.UUID, dims []incidents.BreakdownDimension) error {
	for _, d := range dims {
		if d.Dimension != incidents.DimMessage || len(d.Values) == 0 {
			continue
		}
		fps := make([]string, len(d.Values))
		for i, v := range d.Values {
			fps[i] = v.Fingerprint
		}
		rows, err := pool.Query(ctx, `SELECT app_id, fingerprint, server_caused FROM issues
			WHERE project_id = $1 AND source = 'response' AND server_caused IS NOT NULL AND fingerprint = ANY($2)`, project, fps)
		if err != nil {
			return err
		}
		state := map[string]string{}
		for rows.Next() {
			var app uuid.UUID
			var fp, sc string
			if err := rows.Scan(&app, &fp, &sc); err != nil {
				rows.Close()
				return err
			}
			state[app.String()+fp] = sc
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for i, v := range d.Values {
			d.Values[i].ServerCaused = state[v.AppID.String()+v.Fingerprint]
		}
	}
	return nil
}

// incidentDetail is one Incident with its Alerts, Timeline and assignee.
func incidentDetail(ctx context.Context, q *db.Queries, pool db.DBTX, project uuid.UUID, inc db.Incident) (*incidentOutput, error) {
	names, err := appNames(ctx, q, project, []db.Incident{inc})
	if err != nil {
		return nil, err
	}
	alertRows, err := q.ListIncidentAlerts(ctx, &inc.ID)
	if err != nil {
		return nil, internalError("list incident alerts", err)
	}
	timelineRows, err := q.ListIncidentTimeline(ctx, inc.ID)
	if err != nil {
		return nil, internalError("list incident timeline", err)
	}

	links, err := incidentLinks(ctx, pool, inc.ID)
	if err != nil {
		return nil, err
	}

	out := &incidentOutput{}
	assignees, err := assigneeNames(ctx, q, []db.Incident{inc})
	if err != nil {
		return nil, err
	}
	out.Body.IncidentSummary = incidentSummary(inc, names, assignees)
	if inc.RecurrenceOf != nil {
		origin, err := q.GetIncidentLink(ctx, *inc.RecurrenceOf)
		if err != nil {
			return nil, internalError("get recurrence origin", err)
		}
		out.Body.RecurrenceOf = &IncidentLink{ID: origin.ID.String(), Ref: origin.Ref, Reference: incidents.Reference(origin.Ref)}
	}
	later, err := q.ListIncidentRecurrences(ctx, &inc.ID)
	if err != nil {
		return nil, internalError("list incident recurrences", err)
	}
	out.Body.Recurrences = make([]IncidentLink, 0, len(later))
	for _, l := range later {
		out.Body.Recurrences = append(out.Body.Recurrences, IncidentLink{ID: l.ID.String(), Ref: l.Ref, Reference: incidents.Reference(l.Ref)})
	}
	out.Body.Links = links
	if out.Body.LinkedIncidents, err = incidents.LoadLinks(ctx, pool, inc.ID); err != nil {
		return nil, internalError("list linked incidents", err)
	}
	if out.Body.Cause, out.Body.RelatedIssues, err = incidentCauses(ctx, q, inc); err != nil {
		return nil, err
	}
	if out.Body.Release, err = incidentRelease(ctx, q, inc); err != nil {
		return nil, err
	}
	out.Body.Alerts = make([]IncidentAlert, 0, len(alertRows))
	for _, a := range alertRows {
		kind, sourceID := incidents.SourceOf(a.Kind, a.RuleID, a.HealthCheckID, a.MonitorAppID)
		app := a.RuleAppID
		if a.AlertAppID != nil {
			app = a.AlertAppID
		}
		if app == nil {
			app = a.CheckAppID
		}
		if app == nil && len(inc.AppIds) > 0 {
			app = &inc.AppIds[0]
		}
		out.Body.Alerts = append(out.Body.Alerts, IncidentAlert{
			ID: a.ID.String(), Source: AlertSource{Kind: string(kind), ID: uuidPtr(sourceID), Detector: a.Detector, Name: a.SourceName},
			Scope: AlertScope{AppID: uuidPtr(app), Environment: inc.Environment, Endpoint: a.Endpoint}, State: a.State, Value: a.Value, Baseline: a.Baseline,
			StartedAt: a.StartedAt.UTC(), EndedAt: utcPtr(a.EndedAt),
		})
	}
	out.Body.Timeline = make([]TimelineEntry, 0, len(timelineRows))
	for _, e := range timelineRows {
		payload := map[string]any{}
		if err := json.Unmarshal(e.Payload, &payload); err != nil {
			return nil, internalError("timeline payload", err)
		}
		out.Body.Timeline = append(out.Body.Timeline, TimelineEntry{
			ID: e.ID, At: e.At.UTC(), Kind: e.Kind, Payload: payload,
			Actor: TimelineActor{Kind: e.ActorKind, UserID: uuidPtr(e.ActorUserID), Label: e.ActorLabel},
		})
	}
	return out, nil
}

// incidentCauses is an Incident's Cause and Related issues.
func incidentCauses(ctx context.Context, q *db.Queries, inc db.Incident) (*IncidentCause, []IncidentIssue, error) {
	var cause *IncidentCause
	if inc.CauseFingerprint != nil {
		c, err := q.GetIncidentCauseIssue(ctx, inc.ID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, internalError("get incident cause", err)
		}
		if err == nil {
			cause = &IncidentCause{IncidentIssue: incidentIssue(c.ID, c.AppID, c.Fingerprint, c.Title, c.Source, c.StatusCode, inc.CauseShare), Edited: inc.CauseEdited}
		}
	}
	rows, err := q.ListIncidentRelatedIssues(ctx, inc.ID)
	if err != nil {
		return nil, nil, internalError("list incident related issues", err)
	}
	related := make([]IncidentIssue, 0, len(rows))
	for _, r := range rows {
		related = append(related, incidentIssue(r.ID, r.AppID, r.Fingerprint, r.Title, r.Source, r.StatusCode, &r.Share))
	}
	slices.SortStableFunc(related, func(a, b IncidentIssue) int { return cmp.Compare(*b.Share, *a.Share) })
	return cause, related, nil
}

func incidentIssue(id, app uuid.UUID, fingerprint, title, source string, status *int32, share *float64) IncidentIssue {
	var code *uint16
	if status != nil {
		c := uint16(*status)
		code = &c
	}
	return IncidentIssue{ID: id.String(), AppID: app.String(), Fingerprint: fingerprint, Title: title, Source: source, StatusCode: code, Share: share}
}

// uuidPtr is the string form of an optional id.
func uuidPtr(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

// incidentRelease is the release an Incident is blamed on, with the latest
// faulty check of it in the Incident's environment; nil when none.
func incidentRelease(ctx context.Context, q *db.Queries, inc db.Incident) (*IncidentRelease, error) {
	if inc.CauseReleaseID == nil {
		return nil, nil
	}
	r, err := q.GetIncidentCauseRelease(ctx, db.GetIncidentCauseReleaseParams{ID: *inc.CauseReleaseID, Environment: inc.Environment})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, internalError("get incident release", err)
	}
	out := &IncidentRelease{
		ID: r.ID.String(), Version: r.Version, AppID: uuidPtr(r.AppID), Environment: r.Environment,
		FirstSeen: r.FirstSeen.UTC(), FirstDeployAt: utcPtr(r.FirstDeployAt), Reasons: []releases.Reason{},
		MinutesAfter: releases.MinutesAfter(r.FirstSeen, r.FirstDeployAt, inc.StartedAt),
	}
	c, err := q.GetLatestFaultyReleaseHealthCheck(ctx, db.GetLatestFaultyReleaseHealthCheckParams{ReleaseID: r.ID, Environment: inc.Environment})
	if errors.Is(err, pgx.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return nil, internalError("get incident release check", err)
	}
	at := c.CheckedAt.UTC()
	out.CheckedAt = &at
	if c.PreviousReleaseID != nil && c.PreviousVersion != nil {
		out.Previous = &ReleaseRef{ID: c.PreviousReleaseID.String(), Version: *c.PreviousVersion}
	}
	if err := json.Unmarshal(c.Reasons, &out.Reasons); err != nil {
		return nil, internalError("incident release reasons", err)
	}
	var ev releases.Evidence
	if err := json.Unmarshal(c.Evidence, &ev); err != nil {
		return nil, internalError("incident release evidence", err)
	}
	out.Requests = ev.Current.Metrics.Requests
	return out, nil
}
