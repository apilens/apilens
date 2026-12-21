// Package incidents is the Incident domain (ADR 0012, 0015): the object a
// person responds to, grouping the Alerts of one project and environment.
//
// An Alert joins an Incident inside the transaction that records it, so no
// Alert is ever without one and a replayed evaluation cannot open a second.
// An Alert joins the open Incident of its project, environment and app that
// is recent or has the same cause, reopens a resolved Incident of the same
// cause that resolved lately, and otherwise opens a new one (see Place). The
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

const (
	// JoinWindow is how recently an open Incident must have started, or had
	// an Alert trigger, for another Alert of its app to join it.
	JoinWindow = 10 * time.Minute
	// AutoResolveAfter is how long all of an Incident's Alerts must have been
	// clear for it to resolve.
	AutoResolveAfter = 10 * time.Minute
	// ReopenWindow is how long after it resolved an Incident reopens when its
	// cause fires again; after that a new Incident opens as a Recurrence.
	ReopenWindow = 30 * time.Minute
)

// Incident states (incidents.state).
const (
	StateOpen         = "open"
	StateAcknowledged = "acknowledged"
	StateResolved     = "resolved"
)

// SourceKind is what raised an Alert.
type SourceKind string

// The Alert sources: an alert rule, a health check, the uptime monitor of
// an app environment (whose id is the app's), or a Detector (which has a key
// instead of an id).
const (
	SourceRule        SourceKind = "rule"
	SourceHealthCheck SourceKind = "health_check"
	SourceUptime      SourceKind = "uptime"
	SourceDetector    SourceKind = "detector"
)

// SourceOf is the source of an Alert event of the given alert_events.kind
// ("threshold", "health_check", "uptime" or "detector") and its id: the rule,
// the health check, or the app of the uptime monitor. The id is nil once a
// rule is deleted and for a Detector.
func SourceOf(kind string, ruleID, healthCheckID, monitorAppID *uuid.UUID) (SourceKind, *uuid.UUID) {
	switch kind {
	case "health_check":
		return SourceHealthCheck, healthCheckID
	case "uptime":
		return SourceUptime, monitorAppID
	case "detector":
		return SourceDetector, nil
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
	case SourceDetector:
		return ActorDetector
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

	// The Incident opened while a Mute covered its Alert: it is recorded and
	// labelled muted, and nothing is sent about it.
	TimelineMuteActive TimelineKind = "mute_active"
)

// ActorKind is who did it (incident_timeline.actor_kind).
type ActorKind string

// The actors the engine writes: the Alert's source, or the system.
const (
	ActorRule        ActorKind = "rule"
	ActorDetector    ActorKind = "detector"
	ActorHealthCheck ActorKind = "health_check"
	ActorUptime      ActorKind = "uptime"
	ActorSystem      ActorKind = "system"
)

// Source is the Alert source that raised an Alert.
type Source struct {
	Kind SourceKind
	ID   uuid.UUID
	// Key names a Detector (detect.Key); a rule has an ID instead.
	Key  string
	Name string
}

// Signal is what an Alert is about. An Alert joins an open Incident on
// recency alone only when their Signals match or either is SignalAny, so a
// slowdown does not join an unrelated outage that happens to be open.
type Signal string

// The Signals: failures (errors, failed checks, missing heartbeats), latency,
// or neither (traffic and runtime resources, which can explain both).
const (
	SignalAny     Signal = ""
	SignalFailure Signal = "failure"
	SignalLatency Signal = "latency"
)

// Alert describes an Alert that has just triggered.
type Alert struct {
	ID          uuid.UUID
	Source      Source
	Signal      Signal
	ProjectID   uuid.UUID
	AppID       uuid.UUID
	AppName     string
	Environment string
	// Endpoint is the endpoint of a Detector's Alert; "" for the app level
	// and for a rule's.
	Endpoint string
	// Fingerprint and IssueTitle name the Issue of an Issue Detector's Alert:
	// it groups by the Fingerprint and the Incident is titled after the Issue.
	Fingerprint string
	IssueTitle  string
	// Release is the release a release check's Alert blames (ADR 0026): it
	// groups by the release and names the Incident after it, and the
	// Incident it opens or joins is blamed on it (cause_release_id).
	Release *ReleaseCause
	// StartedAt is when the Alert's breach began.
	StartedAt time.Time
	// At is when the Alert triggered; it is StartedAt when zero.
	At time.Time
}

// ReleaseCause names the release an Alert blames.
type ReleaseCause struct {
	ID      uuid.UUID
	Version string
}

// TimelineReleaseFaulty and TimelineReleaseRecovered record the release
// check's verdicts on the release an Incident is blamed on: it was judged
// faulty (payload release_id, version, previous_version, requests,
// reasons), and later no longer faulty (payload release_id, version,
// verdict). The Incident still resolves by its own rules.
const (
	TimelineReleaseFaulty    TimelineKind = "release_faulty"
	TimelineReleaseRecovered TimelineKind = "release_recovered"
)

// Placement is what became of a triggered Alert.
type Placement int

// The ways an Alert is placed: it opened an Incident, joined an open one, or
// reopened a resolved one.
const (
	Opened Placement = iota
	Joined
	Reopened
)

// Store is the control-plane subset the Incident domain uses; a *db.Queries
// bound to the Alert's transaction satisfies it.
type Store interface {
	NextIncidentRef(ctx context.Context, projectID uuid.UUID) (int32, error)
	CreateIncident(ctx context.Context, arg db.CreateIncidentParams) (db.Incident, error)
	ResolveIncident(ctx context.Context, arg db.ResolveIncidentParams) (db.Incident, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
	SetAlertEventIncident(ctx context.Context, arg db.SetAlertEventIncidentParams) error
	CountTriggeredIncidentAlerts(ctx context.Context, incidentID *uuid.UUID) (int64, error)
	LockIncidentGrouping(ctx context.Context, key string) error
	FindJoinableIncident(ctx context.Context, arg db.FindJoinableIncidentParams) (db.Incident, error)
	FindReopenableIncident(ctx context.Context, arg db.FindReopenableIncidentParams) (db.Incident, error)
	FindRecurrenceOrigin(ctx context.Context, arg db.FindRecurrenceOriginParams) (db.Incident, error)
	JoinIncident(ctx context.Context, arg db.JoinIncidentParams) (db.Incident, error)
	ReopenIncidentForAlert(ctx context.Context, arg db.ReopenIncidentForAlertParams) (db.Incident, error)
	SetIncidentClearSince(ctx context.Context, arg db.SetIncidentClearSinceParams) error
	SetIncidentCauseRelease(ctx context.Context, arg db.SetIncidentCauseReleaseParams) error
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

// ReleaseTitle is the source part of the title of an Incident a release
// check opened.
func ReleaseTitle(version string) string { return "Errors rose after " + version }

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
	if a.Release != nil {
		return "release:" + a.Release.ID.String()
	}
	if a.Fingerprint != "" {
		return "fp:" + a.Fingerprint
	}
	source := a.Source.ID.String()
	if a.Source.Kind == SourceDetector {
		source = a.Source.Key
	}
	return fmt.Sprintf("src:%s:%s:%s:%s:%s", a.Source.Kind, source, a.AppID, a.Environment, a.Endpoint)
}

// title is the generated title: the source, narrowed to the endpoint when the
// Alert has one.
func title(a Alert) string {
	if a.Release != nil {
		return Title(ReleaseTitle(a.Release.Version), a.AppName, a.Environment)
	}
	if a.IssueTitle != "" {
		return Title(a.IssueTitle, a.AppName, a.Environment)
	}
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
	return open(ctx, s, a, nil)
}

func open(ctx context.Context, s Store, a Alert, recurrenceOf *uuid.UUID) (db.Incident, error) {
	ref, err := s.NextIncidentRef(ctx, a.ProjectID)
	if err != nil {
		return db.Incident{}, fmt.Errorf("incidents: next reference: %w", err)
	}
	inc, err := s.CreateIncident(ctx, db.CreateIncidentParams{
		ID: uuid.New(), ProjectID: a.ProjectID, Ref: ref, Environment: a.Environment,
		AppIds: []uuid.UUID{a.AppID}, Title: title(a),
		CauseKey: causeKey(a), StartedAt: a.StartedAt, RecurrenceOf: recurrenceOf, Signal: string(a.Signal), CauseReleaseID: releaseID(a),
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

// Place puts a triggered Alert in an Incident, in the Alert's transaction.
//
// It joins the unresolved Incident of the same project, environment and app
// that started or had an Alert trigger within JoinWindow and is about a
// matching Signal, or has the same
// cause, or whose Cause or Related issue is the Alert's Fingerprint (however
// long ago it started). Failing that, it reopens the Incident of the same
// project, environment, app and cause that resolved within ReopenWindow.
// Failing that, it opens a new Incident, which is a Recurrence of the latest
// resolved Incident of the same project, environment, app and cause, if any.
func Place(ctx context.Context, s Store, a Alert) (db.Incident, Placement, error) {
	if a.At.IsZero() {
		a.At = a.StartedAt
	}
	key := causeKey(a)
	if err := s.LockIncidentGrouping(ctx, fmt.Sprintf("%s:%s:%s", a.ProjectID, a.Environment, a.AppID)); err != nil {
		return db.Incident{}, 0, fmt.Errorf("incidents: lock grouping: %w", err)
	}
	inc, err := s.FindJoinableIncident(ctx, db.FindJoinableIncidentParams{
		ProjectID: a.ProjectID, Environment: a.Environment, AppID: a.AppID, CauseKey: key, Fingerprint: a.Fingerprint, Since: a.At.Add(-JoinWindow),
		Signal: string(a.Signal),
	})
	switch {
	case err == nil:
		if inc, err = s.JoinIncident(ctx, db.JoinIncidentParams{ID: inc.ID, At: a.At, AlertKey: key}); err != nil {
			return db.Incident{}, 0, fmt.Errorf("incidents: join: %w", err)
		}
		if err := blameRelease(ctx, s, &inc, a); err != nil {
			return db.Incident{}, 0, err
		}
		return inc, Joined, attach(ctx, s, inc, a, TimelineAlertJoined)
	case !errors.Is(err, pgx.ErrNoRows):
		return db.Incident{}, 0, fmt.Errorf("incidents: find open: %w", err)
	}
	inc, err = s.FindReopenableIncident(ctx, db.FindReopenableIncidentParams{
		ProjectID: a.ProjectID, Environment: a.Environment, AppID: a.AppID, CauseKey: key, Fingerprint: a.Fingerprint, Since: a.At.Add(-ReopenWindow),
	})
	switch {
	case err == nil:
		if inc, err = s.ReopenIncidentForAlert(ctx, db.ReopenIncidentForAlertParams{ID: inc.ID, At: a.At, AlertKey: key}); err != nil {
			return db.Incident{}, 0, fmt.Errorf("incidents: reopen: %w", err)
		}
		if err := entry(ctx, s, inc.ID, a, TimelineReopened, []byte(`{}`)); err != nil {
			return db.Incident{}, 0, err
		}
		if err := blameRelease(ctx, s, &inc, a); err != nil {
			return db.Incident{}, 0, err
		}
		return inc, Reopened, attach(ctx, s, inc, a, TimelineAlertJoined)
	case !errors.Is(err, pgx.ErrNoRows):
		return db.Incident{}, 0, fmt.Errorf("incidents: find resolved: %w", err)
	}
	var origin *uuid.UUID
	prev, err := s.FindRecurrenceOrigin(ctx, db.FindRecurrenceOriginParams{
		ProjectID: a.ProjectID, Environment: a.Environment, AppID: a.AppID, CauseKey: key, Fingerprint: a.Fingerprint,
	})
	switch {
	case err == nil:
		origin = &prev.ID
	case !errors.Is(err, pgx.ErrNoRows):
		return db.Incident{}, 0, fmt.Errorf("incidents: find recurrence: %w", err)
	}
	inc, err = open(ctx, s, a, origin)
	return inc, Opened, err
}

func releaseID(a Alert) *uuid.UUID {
	if a.Release == nil {
		return nil
	}
	return &a.Release.ID
}

// blameRelease blames an Incident a release check's Alert joined or reopened
// on the Alert's release, unless it already is on one.
func blameRelease(ctx context.Context, s Store, inc *db.Incident, a Alert) error {
	if a.Release == nil || inc.CauseReleaseID != nil {
		return nil
	}
	if err := s.SetIncidentCauseRelease(ctx, db.SetIncidentCauseReleaseParams{ID: inc.ID, ReleaseID: &a.Release.ID}); err != nil {
		return fmt.Errorf("incidents: blame release: %w", err)
	}
	inc.CauseReleaseID = &a.Release.ID
	return nil
}

// attach writes the Alert's Timeline entry and points the Alert at inc.
func attach(ctx context.Context, s Store, inc db.Incident, a Alert, kind TimelineKind) error {
	payload, err := payloadOf(a)
	if err != nil {
		return err
	}
	if err := entry(ctx, s, inc.ID, a, kind, payload); err != nil {
		return err
	}
	if err := s.SetAlertEventIncident(ctx, db.SetAlertEventIncidentParams{ID: a.ID, IncidentID: &inc.ID, SourceName: a.Source.Name}); err != nil {
		return fmt.Errorf("incidents: join alert: %w", err)
	}
	return nil
}

func entry(ctx context.Context, s Store, id uuid.UUID, a Alert, kind TimelineKind, payload []byte) error {
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: id, At: a.StartedAt, Kind: string(kind), ActorKind: string(ActorFor(a.Source.Kind)), ActorLabel: a.Source.Name, Payload: payload,
	}); err != nil {
		return fmt.Errorf("incidents: timeline: %w", err)
	}
	return nil
}

// AlertResolved records that an Alert has resolved at its ended_at: an
// "Alert resolved" entry, and once none of the Incident's Alerts is still
// triggered, the moment the Incident became clear. The Incident resolves
// later, in ResolveQuiet. actor is who resolved it: the Alert's source
// (rule) or the system. An Alert without an Incident is left alone.
func AlertResolved(ctx context.Context, s Store, alert db.AlertEvent, actor ActorKind) error {
	if alert.IncidentID == nil || alert.EndedAt == nil {
		return nil
	}
	at := *alert.EndedAt
	kind, id := SourceOf(alert.Kind, alert.RuleID, alert.HealthCheckID, alert.MonitorAppID)
	source := payloadSource{Kind: kind, Name: alert.SourceName}
	if id != nil {
		source.ID = *id
	}
	if alert.Kind == string(SourceDetector) && alert.Detector != nil {
		source.Kind, source.Key = SourceDetector, *alert.Detector
	}
	payload, err := json.Marshal(alertPayload{AlertID: alert.ID, Source: source})
	if err != nil {
		return err
	}
	label := alert.SourceName
	if actor == ActorSystem {
		label = ""
	}
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: *alert.IncidentID, At: at, Kind: string(TimelineAlertResolved), ActorKind: string(actor),
		ActorLabel: label, Payload: payload,
	}); err != nil {
		return fmt.Errorf("incidents: timeline: %w", err)
	}
	firing, err := s.CountTriggeredIncidentAlerts(ctx, alert.IncidentID)
	if err != nil {
		return fmt.Errorf("incidents: count firing alerts: %w", err)
	}
	if firing > 0 {
		return nil
	}
	if err := s.SetIncidentClearSince(ctx, db.SetIncidentClearSinceParams{ID: *alert.IncidentID, ClearSince: at}); err != nil {
		return fmt.Errorf("incidents: clear since: %w", err)
	}
	return nil
}

// QuietStore is the control-plane subset ResolveQuiet uses.
type QuietStore interface {
	ResolveQuietIncidents(ctx context.Context, arg db.ResolveQuietIncidentsParams) ([]db.Incident, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
}

// ResolveQuiet resolves every Incident whose Alerts have all been clear for
// AutoResolveAfter at now, with a "resolved" Timeline entry each, and returns
// them. An Incident a person reopened has no clear_since and is left open.
func ResolveQuiet(ctx context.Context, s QuietStore, now time.Time) ([]db.Incident, error) {
	resolved, err := s.ResolveQuietIncidents(ctx, db.ResolveQuietIncidentsParams{ResolvedAt: now, ClearBefore: now.Add(-AutoResolveAfter)})
	if err != nil {
		return nil, fmt.Errorf("incidents: resolve quiet: %w", err)
	}
	for _, inc := range resolved {
		if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
			IncidentID: inc.ID, At: now, Kind: string(TimelineResolved), ActorKind: string(ActorSystem), Payload: []byte(`{}`),
		}); err != nil {
			return nil, fmt.Errorf("incidents: timeline: %w", err)
		}
	}
	return resolved, nil
}
