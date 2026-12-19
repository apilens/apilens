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
	"github.com/apilens/apilens/internal/incidents"
)

// IncidentNotifyStore is the control-plane subset that decides whether an
// Incident transition notifies; a *db.Queries bound to the transition's
// transaction satisfies it.
type IncidentNotifyStore interface {
	GetIncidentEnvironmentNotifies(ctx context.Context, id uuid.UUID) (bool, error)
	GetIncidentMuted(ctx context.Context, id uuid.UUID) (bool, error)
	GetIncidentQuiet(ctx context.Context, id uuid.UUID) (bool, error)
	SetIncidentMuted(ctx context.Context, arg db.SetIncidentMutedParams) error
	FindActiveMuteForIncident(ctx context.Context, arg db.FindActiveMuteForIncidentParams) (db.Mute, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
}

// NotifySeverityRaisedIn is an incidents.RefreshOptions.OnSeverityRaised
// that enqueues the "Severity raised" notification in the rise's transaction.
func NotifySeverityRaisedIn(jobs Enqueuer) func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error {
	return func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error {
		return notifyIncident(ctx, db.New(tx), jobs, tx, IncidentChange{ID: id, Kind: NotifySeverityRaised, At: at})
	}
}

// NotifyResolvedIn is an incidents.RefreshOptions.OnResolved that enqueues
// the "resolved" notification of an Incident that resolved on a deploy, in the
// transaction that resolved it.
func NotifyResolvedIn(jobs Enqueuer) func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error {
	return func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error {
		return notifyIncident(ctx, db.New(tx), jobs, tx, IncidentChange{ID: id, Kind: NotifyResolved, At: at})
	}
}

// NotifyIncidentChange announces a transition a person made (resolved or
// reopened by hand) in the transaction that made it, exactly as the
// automatic transition would.
func NotifyIncidentChange(ctx context.Context, jobs Enqueuer, tx pgx.Tx, c IncidentChange) error {
	return notifyIncident(ctx, db.New(tx), jobs, tx, c)
}

// incidentMuted reports whether a Mute silences the transition. An Incident
// that opens or reopens while a Mute covers one of its Alerts is labelled
// muted, with a "Mute active" entry on its Timeline, and stays silent for the
// rest of its life; any other transition follows the label.
func incidentMuted(ctx context.Context, q IncidentNotifyStore, c IncidentChange) (bool, error) {
	if c.Kind != NotifyOpened && c.Kind != NotifyReopened {
		muted, err := q.GetIncidentMuted(ctx, c.ID)
		if err != nil {
			return false, fmt.Errorf("alerts: incident muted: %w", err)
		}
		return muted, nil
	}
	mute, err := q.FindActiveMuteForIncident(ctx, db.FindActiveMuteForIncidentParams{IncidentID: &c.ID, At: c.At})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		if c.Kind == NotifyReopened {
			return false, q.SetIncidentMuted(ctx, db.SetIncidentMutedParams{ID: c.ID, Muted: false})
		}
		return false, nil
	case err != nil:
		return false, fmt.Errorf("alerts: find mute: %w", err)
	}
	if err := q.SetIncidentMuted(ctx, db.SetIncidentMutedParams{ID: c.ID, Muted: true}); err != nil {
		return false, fmt.Errorf("alerts: label incident muted: %w", err)
	}
	payload, err := json.Marshal(map[string]any{"mute_id": mute.ID, "ends_at": mute.EndsAt, "notification": c.Kind})
	if err != nil {
		return false, err
	}
	if _, err := q.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: c.ID, At: c.At, Kind: string(incidents.TimelineMuteActive), ActorKind: string(incidents.ActorSystem), Payload: payload,
	}); err != nil {
		return false, fmt.Errorf("alerts: timeline: %w", err)
	}
	return true, nil
}

// notifyIncident announces an Incident transition in the transaction that
// made it: an alerts.notify job; or, when a Mute covers the Incident, only
// its "Mute active" entry; or, when a person quieted the Incident until it
// gets worse or its environment is not production and has its Incident
// notifications off, a "not notified" entry on its Timeline and nothing sent.
// A Severity rise, or a person reopening the Incident, ends the quiet before
// it is announced; reopening on its own does not.
func notifyIncident(ctx context.Context, q IncidentNotifyStore, jobs Enqueuer, tx pgx.Tx, c IncidentChange) error {
	if muted, err := incidentMuted(ctx, q, c); err != nil || muted {
		return err
	}
	quiet, err := q.GetIncidentQuiet(ctx, c.ID)
	if err != nil {
		return fmt.Errorf("alerts: incident quiet: %w", err)
	}
	if quiet {
		return notNotified(ctx, q, c, "quiet")
	}
	notifies, err := q.GetIncidentEnvironmentNotifies(ctx, c.ID)
	if err != nil {
		return fmt.Errorf("alerts: incident environment: %w", err)
	}
	if !notifies {
		return notNotified(ctx, q, c, "non_production")
	}
	if _, err := jobs.InsertTx(ctx, tx, NotifyArgs{EventID: c.ID, Notification: c.Kind, At: c.At}, nil); err != nil {
		return fmt.Errorf("alerts: enqueue notification: %w", err)
	}
	return nil
}

// notNotified records on the Incident's Timeline that the transition was not
// notified, and why.
func notNotified(ctx context.Context, q IncidentNotifyStore, c IncidentChange, reason string) error {
	if _, err := q.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: c.ID, At: c.At, Kind: string(incidents.TimelineNotNotified), ActorKind: string(incidents.ActorSystem),
		Payload: []byte(`{"reason":"` + reason + `","notification":"` + string(c.Kind) + `"}`),
	}); err != nil {
		return fmt.Errorf("alerts: timeline: %w", err)
	}
	return nil
}
