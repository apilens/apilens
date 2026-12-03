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

// The Alert sources. Health checks and uptime monitors arrive with their
// tickets.
const (
	SourceRule     SourceKind = "rule"
	SourceDetector SourceKind = "detector"
)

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
	ActorRule     ActorKind = "rule"
	ActorDetector ActorKind = "detector"
	ActorSystem   ActorKind = "system"
)

// Source is the Alert source that raised an Alert.
type Source struct {
	Kind SourceKind
	ID   uuid.UUID
	// Key names a Detector (detect.Key); a rule has an ID instead.
	Key  string
	Name string
}

// actor is who an Alert's source acts as on the Timeline.
func (k SourceKind) actor() ActorKind {
	if k == SourceDetector {
		return ActorDetector
	}
	return ActorRule
}

// Alert describes an Alert that has just triggered.
type Alert struct {
	ID          uuid.UUID
	Source      Source
	ProjectID   uuid.UUID
	AppID       uuid.UUID
	AppName     string
	Environment string
	// Endpoint is the endpoint of a Detector's Alert; "" for the app level
	// and for a rule's.
	Endpoint string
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

// Title generates an Incident's title from the rule or Detector and its scope.
func Title(rule, app, environment string) string {
	t := []rune(strings.TrimSpace(rule) + " on " + app + " · " + environment)
	if len(t) > maxTitle {
		t = t[:maxTitle]
	}
	return string(t)
}

// causeKey names what grouped an Incident until it has a Cause.
func causeKey(a Alert) string {
	source := a.Source.ID.String()
	if a.Source.Kind == SourceDetector {
		source = a.Source.Key
	}
	return fmt.Sprintf("src:%s:%s:%s:%s:%s", a.Source.Kind, source, a.AppID, a.Environment, a.Endpoint)
}

// title is the generated title: the source, narrowed to the endpoint when the
// Alert has one.
func title(a Alert) string {
	name := a.Source.Name
	if a.Endpoint != "" {
		name = strings.TrimSpace(name) + " · " + a.Endpoint
	}
	return Title(name, a.AppName, a.Environment)
}

type alertPayload struct {
	AlertID uuid.UUID     `json:"alert_id"`
	Source  payloadSource `json:"source"`
}

type payloadSource struct {
	Kind SourceKind `json:"kind"`
	ID   uuid.UUID  `json:"id,omitzero"`
	Key  string     `json:"key,omitempty"`
	Name string     `json:"name"`
}

func payloadOf(a Alert) ([]byte, error) {
	return json.Marshal(alertPayload{AlertID: a.ID, Source: payloadSource{Kind: a.Source.Kind, ID: a.Source.ID, Key: a.Source.Key, Name: a.Source.Name}})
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
		AppIds: []uuid.UUID{a.AppID}, Title: title(a),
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
			IncidentID: inc.ID, At: a.StartedAt, Kind: string(e.kind), ActorKind: string(a.Source.Kind.actor()),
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
// resolved it: the Alert's source (rule) or the system. An Alert without an
// Incident is left alone. It reports whether the Incident resolved.
func AlertResolved(ctx context.Context, s Store, alert db.AlertEvent, actor ActorKind) (bool, error) {
	if alert.IncidentID == nil || alert.EndedAt == nil {
		return false, nil
	}
	at := *alert.EndedAt
	source := payloadSource{Kind: SourceRule, Name: alert.SourceName}
	if alert.RuleID != nil {
		source.ID = *alert.RuleID
	}
	if alert.Kind == string(SourceDetector) && alert.Detector != nil {
		source.Kind, source.Key = SourceDetector, *alert.Detector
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
