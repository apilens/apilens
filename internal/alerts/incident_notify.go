package alerts

import (
	"context"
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
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
}

// NotifySeverityRaisedIn is an incidents.RefreshOptions.OnSeverityRaised
// that enqueues the "Severity raised" notification in the rise's transaction.
func NotifySeverityRaisedIn(jobs Enqueuer) func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error {
	return func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error {
		return notifyIncident(ctx, db.New(tx), jobs, tx, IncidentChange{ID: id, Kind: NotifySeverityRaised, At: at})
	}
}

// notifyIncident announces an Incident transition in the transaction that
// made it: an alerts.notify job, or, when the Incident's environment is not
// production and has its Incident notifications off, a "not notified" entry
// on its Timeline and nothing sent.
func notifyIncident(ctx context.Context, q IncidentNotifyStore, jobs Enqueuer, tx pgx.Tx, c IncidentChange) error {
	notifies, err := q.GetIncidentEnvironmentNotifies(ctx, c.ID)
	if err != nil {
		return fmt.Errorf("alerts: incident environment: %w", err)
	}
	if !notifies {
		if _, err := q.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
			IncidentID: c.ID, At: c.At, Kind: string(incidents.TimelineNotNotified), ActorKind: string(incidents.ActorSystem),
			Payload: []byte(`{"reason":"non_production","notification":"` + string(c.Kind) + `"}`),
		}); err != nil {
			return fmt.Errorf("alerts: timeline: %w", err)
		}
		return nil
	}
	if _, err := jobs.InsertTx(ctx, tx, NotifyArgs{EventID: c.ID, Notification: c.Kind, At: c.At}, nil); err != nil {
		return fmt.Errorf("alerts: enqueue notification: %w", err)
	}
	return nil
}
