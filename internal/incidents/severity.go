package incidents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// Severity follows Impact (ADR 0014): it is computed when an Incident opens
// and on every Impact evaluation, only ever rises on its own, and stops
// changing on its own once a person sets it.

// The Incident severities, most severe first (incidents.severity).
const (
	SeverityCritical = "critical"
	SeverityHigh     = "high"
	SeverityMedium   = "medium"
	SeverityLow      = "low"
)

// SeverityNotifyEvery is the least time between two "Severity raised"
// notifications of one Incident.
const SeverityNotifyEvery = 15 * time.Minute

// TimelineSeverityChanged records every change of Severity, automatic or by a
// person; its payload names the old and new Severity and who changed it.
const TimelineSeverityChanged TimelineKind = "severity_changed"

// Starting calibration of the Severity table, to be tuned by the
// acceptance replay and the false-positive budget.
const (
	criticalFailingShare = 0.5
	criticalConsumers    = 25
	highFailingShare     = 0.2
	highConsumers        = 5
)

var severityOrder = []string{SeverityCritical, SeverityHigh, SeverityMedium, SeverityLow}

// SeverityInput is what Severity is computed from.
type SeverityInput struct {
	// Production is whether the Incident's environment is production.
	Production bool
	// FailingShare is the peak fraction, 0 to 1, of a minute's requests that failed.
	FailingShare float64
	// Consumers is the identified Affected consumers; AnonymousShare above
	// zero adds the one Consumer anonymous traffic counts as.
	Consumers      int
	AnonymousShare float64
	// AppDown is whether the app's uptime monitor fires.
	AppDown bool
	// LatencyOnly is whether every Alert is about latency, so nothing fails.
	LatencyOnly bool
}

// SeverityOf is the Severity an Impact calls for. Non-production
// environments are capped at Medium.
func SeverityOf(in SeverityInput) string {
	consumers := in.Consumers
	if in.AnonymousShare > 0 {
		consumers++
	}
	switch {
	case in.LatencyOnly:
		return SeverityLow
	case in.Production && (in.FailingShare >= criticalFailingShare || consumers >= criticalConsumers || in.AppDown):
		return SeverityCritical
	case !in.Production:
		return SeverityMedium
	case in.FailingShare >= highFailingShare || consumers >= highConsumers:
		return SeverityHigh
	}
	return SeverityMedium
}

// HigherSeverity reports whether a is more severe than b.
func HigherSeverity(a, b string) bool {
	return slices.Index(severityOrder, a) < slices.Index(severityOrder, b)
}

// SeverityStore is the control-plane subset Severity changes use; a
// *db.Queries bound to a transaction satisfies it.
type SeverityStore interface {
	LockIncidentSeverity(ctx context.Context, id uuid.UUID) (db.LockIncidentSeverityRow, error)
	SetIncidentSeverity(ctx context.Context, arg db.SetIncidentSeverityParams) error
	SetIncidentQuiet(ctx context.Context, arg db.SetIncidentQuietParams) (db.Incident, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
}

type severityChange struct {
	From string `json:"from"`
	To   string `json:"to"`
	// By is "system" for an automatic change, "user" for a person's.
	By string `json:"by"`
}

// SeverityResult is what an automatic Severity evaluation did.
type SeverityResult struct {
	Changed bool
	Raised  bool
	// Notify is true when the rise is to be announced: no "Severity raised"
	// notification went out in the last SeverityNotifyEvery.
	Notify bool
}

// EvaluateSeverity applies the Severity the input calls for to an open or
// acknowledged Incident in the caller's transaction. It never lowers Severity, except at
// the first evaluation (before its Impact was ever computed), and leaves an
// Incident a person set alone. A rise ends the Incident's quiet, so the
// notification of the rise is not held back.
func EvaluateSeverity(ctx context.Context, s SeverityStore, id uuid.UUID, in SeverityInput, now time.Time) (SeverityResult, error) {
	cur, err := s.LockIncidentSeverity(ctx, id)
	if err != nil {
		return SeverityResult{}, fmt.Errorf("incidents: lock severity: %w", err)
	}
	if cur.SeverityOverridden || (cur.State != StateOpen && cur.State != StateAcknowledged) {
		return SeverityResult{}, nil
	}
	want := SeverityOf(in)
	raised := HigherSeverity(want, cur.Severity)
	if want == cur.Severity || (!raised && cur.ImpactAt != nil) {
		return SeverityResult{}, nil
	}
	res := SeverityResult{Changed: true, Raised: raised}
	notified := cur.SeverityNotifiedAt
	if raised && (notified == nil || now.Sub(*notified) >= SeverityNotifyEvery) {
		res.Notify, notified = true, &now
	}
	if err := s.SetIncidentSeverity(ctx, db.SetIncidentSeverityParams{ID: id, Severity: want, Overridden: false, NotifiedAt: notified}); err != nil {
		return SeverityResult{}, fmt.Errorf("incidents: set severity: %w", err)
	}
	if err := severityEntry(ctx, s, id, now, ActorSystem, "", severityChange{From: cur.Severity, To: want, By: "system"}); err != nil {
		return SeverityResult{}, err
	}
	if raised && cur.Quiet {
		if err := endQuiet(ctx, s, id, now, want); err != nil {
			return SeverityResult{}, err
		}
	}
	return res, nil
}

// endQuiet ends the quiet of an Incident whose Severity rose to severity.
func endQuiet(ctx context.Context, s SeverityStore, id uuid.UUID, at time.Time, severity string) error {
	if _, err := s.SetIncidentQuiet(ctx, db.SetIncidentQuietParams{ID: id, Quiet: false}); err != nil {
		return fmt.Errorf("incidents: end quiet: %w", err)
	}
	raw, err := json.Marshal(map[string]string{"severity": severity})
	if err != nil {
		return err
	}
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: id, At: at, Kind: string(TimelineQuietEnded), ActorKind: string(ActorSystem), Payload: raw,
	}); err != nil {
		return fmt.Errorf("incidents: timeline: %w", err)
	}
	return nil
}

func severityEntry(ctx context.Context, s SeverityStore, id uuid.UUID, at time.Time, kind ActorKind, label string, c severityChange) error {
	raw, err := json.Marshal(c)
	if err != nil {
		return err
	}
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: id, At: at, Kind: string(TimelineSeverityChanged), ActorKind: string(kind), ActorLabel: label, Payload: raw,
	}); err != nil {
		return fmt.Errorf("incidents: timeline: %w", err)
	}
	return nil
}

// ErrSeverity is returned for a Severity that is not critical, high, medium
// or low.
var ErrSeverity = errors.New("incidents: unknown severity")

// SetSeverity sets the Severity by a person: any value, in any environment.
// After it the Incident's Severity no longer changes on its own. The Timeline
// names the person.
func SetSeverity(ctx context.Context, s SeverityStore, id uuid.UUID, by Actor, severity string) error {
	if !slices.Contains(severityOrder, severity) {
		return ErrSeverity
	}
	cur, err := s.LockIncidentSeverity(ctx, id)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrState
		}
		return fmt.Errorf("incidents: lock severity: %w", err)
	}
	if err := s.SetIncidentSeverity(ctx, db.SetIncidentSeverityParams{ID: id, Severity: severity, Overridden: true, NotifiedAt: cur.SeverityNotifiedAt}); err != nil {
		return fmt.Errorf("incidents: set severity: %w", err)
	}
	user := by.UserID
	raw, err := json.Marshal(severityChange{From: cur.Severity, To: severity, By: "user"})
	if err != nil {
		return err
	}
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: id, At: time.Now().UTC(), Kind: string(TimelineSeverityChanged), ActorKind: string(ActorUser),
		ActorUserID: &user, ActorLabel: by.Label, Payload: raw,
	}); err != nil {
		return fmt.Errorf("incidents: timeline: %w", err)
	}
	return nil
}
