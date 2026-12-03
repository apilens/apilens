// Package incidents is the Incident domain (ADR 0012, 0015): the object a
// person responds to, grouping the Alerts of one project and environment.
//
// An Alert joins an Incident inside the transaction that records it, so no
// Alert is ever without one and a replayed evaluation cannot open a second.
// Today every Alert opens its own Incident; grouping comes later. The
// package imports neither alerts nor query: the Alert's source hands it a
// description of the Alert and a transaction-bound Store.
package incidents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// maxTitle is the longest Incident title (incidents.title).
const maxTitle = 256

// Incident states (incidents.state).
const (
	StateOpen     = "open"
	StateResolved = "resolved"
)

// SourceKind is what raised an Alert.
type SourceKind string

// The Alert sources: an alert rule, a health check, or the uptime monitor of
// an app environment (whose id is the app's). Detectors arrive with their
// ticket.
const (
	SourceRule        SourceKind = "rule"
	SourceHealthCheck SourceKind = "health_check"
	SourceUptime      SourceKind = "uptime"
)

// SourceOf is the source of an Alert event of the given alert_events.kind
// ("threshold", "health_check" or "uptime") and its id: the rule, the
// health check, or the app of the uptime monitor. The id is nil once a
// rule is deleted.
func SourceOf(kind string, ruleID, healthCheckID, monitorAppID *uuid.UUID) (SourceKind, *uuid.UUID) {
	switch kind {
	case "health_check":
		return SourceHealthCheck, healthCheckID
	case "uptime":
		return SourceUptime, monitorAppID
	}
	return SourceRule, ruleID
}

// ActorFor is the Timeline actor of an Alert's source.
func ActorFor(k SourceKind) ActorKind {
	switch k {
	case SourceHealthCheck:
		return ActorHealthCheck
	case SourceUptime:
		return ActorUptime
	}
	return ActorRule
}

// TimelineKind is what happened to an Incident (incident_timeline.kind).
type TimelineKind string

// The Timeline entries written so far.
const (
	TimelineOpened        TimelineKind = "opened"
	TimelineAlertJoined   TimelineKind = "alert_joined"
	TimelineAlertResolved TimelineKind = "alert_resolved"
	TimelineResolved      TimelineKind = "resolved"

	// A notification of the Incident was delivered to, or failed on, one
	// channel; or was not sent because its environment is not production
	// and has its Incident notifications off.
	TimelineNotificationSent   TimelineKind = "notification_sent"
	TimelineNotificationFailed TimelineKind = "notification_failed"
	TimelineNotNotified        TimelineKind = "not_notified"
)

// ActorKind is who did it (incident_timeline.actor_kind).
type ActorKind string

// The actors the engine writes: the Alert's source, or the system.
const (
	ActorRule        ActorKind = "rule"
	ActorHealthCheck ActorKind = "health_check"
	ActorUptime      ActorKind = "uptime"
	ActorSystem      ActorKind = "system"
)

// Source is the Alert source that raised an Alert.
type Source struct {
	Kind SourceKind
	ID   uuid.UUID
	Name string
}

// Alert describes an Alert that has just triggered.
type Alert struct {
	ID          uuid.UUID
	Source      Source
	ProjectID   uuid.UUID
	AppID       uuid.UUID
	AppName     string
	Environment string
	// StartedAt is when the Alert's breach began.
	StartedAt time.Time
}

// Store is the control-plane subset the Incident domain uses; a *db.Queries
// bound to the Alert's transaction satisfies it.
type Store interface {
	NextIncidentRef(ctx context.Context, projectID uuid.UUID) (int32, error)
	CreateIncident(ctx context.Context, arg db.CreateIncidentParams) (db.Incident, error)
	ResolveIncident(ctx context.Context, arg db.ResolveIncidentParams) (db.Incident, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
	SetAlertEventIncident(ctx context.Context, arg db.SetAlertEventIncidentParams) error
	CountTriggeredIncidentAlerts(ctx context.Context, incidentID *uuid.UUID) (int64, error)
}

// Reference is the number shown to people: INC-<ref>.
func Reference(ref int32) string { return fmt.Sprintf("INC-%d", ref) }

// Title generates an Incident's title from its source's name (a rule's
// name, a health check's URL, "No heartbeats") and its scope.
func Title(source, app, environment string) string {
	t := []rune(strings.TrimSpace(source) + " on " + app + " · " + environment)
	if len(t) > maxTitle {
		t = t[:maxTitle]
	}
	return string(t)
}

// HealthCheckSourceName is a health check's name in Incidents: its URL
// without scheme, query and fragment, so a token in the query never shows.
func HealthCheckSourceName(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return rawURL
	}
	return u.Host + u.EscapedPath()
}

// UptimeSourceName is the name of an app environment's uptime monitor.
const UptimeSourceName = "No heartbeats"

// causeKey names what grouped an Incident until it has a Cause.
func causeKey(a Alert) string {
	return fmt.Sprintf("src:%s:%s:%s:%s:", a.Source.Kind, a.Source.ID, a.AppID, a.Environment)
}

type alertPayload struct {
	AlertID uuid.UUID     `json:"alert_id"`
	Source  payloadSource `json:"source"`
}

type payloadSource struct {
	Kind SourceKind `json:"kind"`
	ID   uuid.UUID  `json:"id"`
	Name string     `json:"name"`
}

func payloadOf(a Alert) ([]byte, error) {
	return json.Marshal(alertPayload{AlertID: a.ID, Source: payloadSource{Kind: a.Source.Kind, ID: a.Source.ID, Name: a.Source.Name}})
}

// Open opens a new Incident for a triggered Alert: it takes the project's
// next reference, writes the "opened" and "Alert joined" Timeline entries
// and points the Alert at the Incident. Call it in the Alert's transaction.
func Open(ctx context.Context, s Store, a Alert) (db.Incident, error) {
	ref, err := s.NextIncidentRef(ctx, a.ProjectID)
	if err != nil {
		return db.Incident{}, fmt.Errorf("incidents: next reference: %w", err)
	}
	inc, err := s.CreateIncident(ctx, db.CreateIncidentParams{
		ID: uuid.New(), ProjectID: a.ProjectID, Ref: ref, Environment: a.Environment,
		AppIds: []uuid.UUID{a.AppID}, Title: Title(a.Source.Name, a.AppName, a.Environment),
		CauseKey: causeKey(a), StartedAt: a.StartedAt,
	})
	if err != nil {
		return db.Incident{}, fmt.Errorf("incidents: create: %w", err)
	}
	payload, err := payloadOf(a)
	if err != nil {
		return db.Incident{}, err
	}
	for _, e := range []struct {
		kind    TimelineKind
		payload []byte
	}{{TimelineOpened, []byte(`{}`)}, {TimelineAlertJoined, payload}} {
		if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
			IncidentID: inc.ID, At: a.StartedAt, Kind: string(e.kind), ActorKind: string(ActorFor(a.Source.Kind)),
			ActorLabel: a.Source.Name, Payload: e.payload,
		}); err != nil {
			return db.Incident{}, fmt.Errorf("incidents: timeline: %w", err)
		}
	}
	if err := s.SetAlertEventIncident(ctx, db.SetAlertEventIncidentParams{ID: a.ID, IncidentID: &inc.ID, SourceName: a.Source.Name}); err != nil {
		return db.Incident{}, fmt.Errorf("incidents: join alert: %w", err)
	}
	return inc, nil
}

// AlertResolved records that an Alert has resolved at its ended_at: an
// "Alert resolved" entry, and once none of the Incident's Alerts is still
// triggered, the Incident resolves with a "resolved" entry. actor is who
// resolved it: the Alert's source (ActorFor its kind) or the system. An Alert without an
// Incident is left alone. It reports whether the Incident resolved.
func AlertResolved(ctx context.Context, s Store, alert db.AlertEvent, actor ActorKind) (bool, error) {
	if alert.IncidentID == nil || alert.EndedAt == nil {
		return false, nil
	}
	at := *alert.EndedAt
	kind, id := SourceOf(alert.Kind, alert.RuleID, alert.HealthCheckID, alert.MonitorAppID)
	source := payloadSource{Kind: kind, Name: alert.SourceName}
	if id != nil {
		source.ID = *id
	}
	payload, err := json.Marshal(alertPayload{AlertID: alert.ID, Source: source})
	if err != nil {
		return false, err
	}
	label := alert.SourceName
	if actor == ActorSystem {
		label = ""
	}
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: *alert.IncidentID, At: at, Kind: string(TimelineAlertResolved), ActorKind: string(actor),
		ActorLabel: label, Payload: payload,
	}); err != nil {
		return false, fmt.Errorf("incidents: timeline: %w", err)
	}
	firing, err := s.CountTriggeredIncidentAlerts(ctx, alert.IncidentID)
	if err != nil {
		return false, fmt.Errorf("incidents: count firing alerts: %w", err)
	}
	if firing > 0 {
		return false, nil
	}
	if _, err := s.ResolveIncident(ctx, db.ResolveIncidentParams{ID: *alert.IncidentID, ResolvedAt: at}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		return false, fmt.Errorf("incidents: resolve: %w", err)
	}
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: *alert.IncidentID, At: at, Kind: string(TimelineResolved), ActorKind: string(ActorSystem), Payload: []byte(`{}`),
	}); err != nil {
		return false, fmt.Errorf("incidents: timeline: %w", err)
	}
	return true, nil
}
