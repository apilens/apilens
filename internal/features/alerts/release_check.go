package alerts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/alerts/detect"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/features/releases"
)

// ReleaseIncidents raises and clears the Alerts of the release check
// (ADR 0026, detect.ReleaseCheck) for the release health job, in that job's
// transaction. An Alert of the release check is a Detector Alert of its app
// environment (at most one open at a time); it is placed in an Incident by
// the Incident module's own grouping, reopen and recurrence rules, blamed on
// the release, and its Incident is announced exactly as any Detector's is:
// Mutes, the per-environment Incident notification switch and the
// notification channels all apply. It satisfies releases.IncidentRaiser.
type ReleaseIncidents struct {
	jobs Enqueuer
}

// NewReleaseIncidents returns the release check's Alert source; with a nil
// jobs nothing is announced.
func NewReleaseIncidents(jobs Enqueuer) *ReleaseIncidents { return &ReleaseIncidents{jobs: jobs} }

var _ releases.IncidentRaiser = (*ReleaseIncidents)(nil)

type releaseFaultyPayload struct {
	ReleaseID       uuid.UUID         `json:"release_id"`
	Version         string            `json:"version"`
	PreviousVersion string            `json:"previous_version"`
	Requests        uint64            `json:"requests"`
	Reasons         []releases.Reason `json:"reasons"`
}

// Raise opens the release check's Alert for a release environment that
// turned faulty and places it in an Incident. An Alert of the same app
// environment still open (an earlier release's) resolves first: the newer
// release supersedes it. It returns nil ids, and does nothing, when the
// release check is off for the app.
func (r *ReleaseIncidents) Raise(ctx context.Context, tx pgx.Tx, f releases.FaultyRelease) (*uuid.UUID, *uuid.UUID, error) {
	q := db.New(tx)
	key := detect.ReleaseCheck
	on, err := q.IsDetectorEnabledForApp(ctx, db.IsDetectorEnabledForAppParams{AppID: f.AppID, Detector: string(key)})
	if err != nil {
		return nil, nil, fmt.Errorf("alerts: release check enabled: %w", err)
	}
	if !on {
		return nil, nil, nil
	}
	if err := q.LockDetectorScope(ctx, fmt.Sprintf("detector:%s:%s:%s:%s:", f.ProjectID, key, f.AppID, f.Environment)); err != nil {
		return nil, nil, fmt.Errorf("alerts: lock release check: %w", err)
	}
	open, err := q.GetOpenDetectorAlertEvent(ctx, db.GetOpenDetectorAlertEventParams{
		ProjectID: &f.ProjectID, Detector: string(key), AppID: &f.AppID, Environment: &f.Environment,
	})
	switch {
	case err == nil:
		if err := resolveDetectorAlert(ctx, q, open.ID, f.At); err != nil {
			return nil, nil, err
		}
	case !errors.Is(err, pgx.ErrNoRows):
		return nil, nil, fmt.Errorf("alerts: open release alert: %w", err)
	}
	ev, err := q.OpenDetectorAlertEvent(ctx, db.OpenDetectorAlertEventParams{
		ID: uuid.New(), ProjectID: &f.ProjectID, AppID: &f.AppID, Environment: &f.Environment,
		Detector: addr(string(key)), Value: f.Value, Baseline: addr(f.Baseline), StartedAt: f.At, SourceName: key.Name(),
	})
	if err != nil {
		return nil, nil, fmt.Errorf("alerts: open release alert: %w", err)
	}
	inc, placed, err := incidents.Place(ctx, q, incidents.Alert{
		ID: ev.ID, Source: incidents.Source{Kind: incidents.SourceDetector, Key: string(key), Name: key.Name()},
		ProjectID: f.ProjectID, AppID: f.AppID, AppName: f.AppName, Environment: f.Environment,
		Release: &incidents.ReleaseCause{ID: f.ReleaseID, Version: f.Version}, StartedAt: f.At, At: f.At,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("alerts: place release alert: %w", err)
	}
	payload, err := json.Marshal(releaseFaultyPayload{
		ReleaseID: f.ReleaseID, Version: f.Version, PreviousVersion: f.PreviousVersion, Requests: f.Requests, Reasons: f.Reasons,
	})
	if err != nil {
		return nil, nil, err
	}
	if _, err := q.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: inc.ID, At: f.At, Kind: string(incidents.TimelineReleaseFaulty), ActorKind: string(incidents.ActorDetector),
		ActorLabel: key.Name(), Payload: payload,
	}); err != nil {
		return nil, nil, fmt.Errorf("alerts: timeline: %w", err)
	}
	if r.jobs != nil {
		var kind NotificationKind
		switch placed {
		case incidents.Opened:
			kind = NotifyOpened
		case incidents.Reopened:
			kind = NotifyReopened
		}
		if kind != "" {
			if err := notifyIncident(ctx, q, r.jobs, tx, IncidentChange{ID: inc.ID, Kind: kind, At: f.At}); err != nil {
				return nil, nil, err
			}
		}
	}
	return &ev.ID, &inc.ID, nil
}

// Clear resolves the release check's Alert of a release environment that is
// no longer faulty and notes the verdict on its Incident's Timeline. The
// Incident resolves by its own rules (incidents.ResolveQuiet).
func (r *ReleaseIncidents) Clear(ctx context.Context, tx pgx.Tx, c releases.RecoveredRelease) error {
	q := db.New(tx)
	if err := resolveDetectorAlert(ctx, q, c.AlertID, c.At); err != nil {
		return err
	}
	if c.IncidentID == nil {
		return nil
	}
	payload, err := json.Marshal(map[string]any{"release_id": c.ReleaseID, "version": c.Version, "verdict": c.Verdict})
	if err != nil {
		return err
	}
	if _, err := q.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: *c.IncidentID, At: c.At, Kind: string(incidents.TimelineReleaseRecovered), ActorKind: string(incidents.ActorDetector),
		ActorLabel: detect.ReleaseCheck.Name(), Payload: payload,
	}); err != nil {
		return fmt.Errorf("alerts: timeline: %w", err)
	}
	return nil
}

// resolveDetectorAlert resolves an Alert at at, when it is still open, and
// records that in its Incident.
func resolveDetectorAlert(ctx context.Context, q *db.Queries, id uuid.UUID, at time.Time) error {
	ev, err := q.ResolveAlertEvent(ctx, db.ResolveAlertEventParams{ID: id, EndedAt: at})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("alerts: resolve release alert: %w", err)
	}
	if err := incidents.AlertResolved(ctx, q, ev, incidents.ActorDetector); err != nil {
		return fmt.Errorf("alerts: resolve alert in incident: %w", err)
	}
	return nil
}
