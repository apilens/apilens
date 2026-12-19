package alerts

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

type quietStore struct {
	quiet   bool
	entries []db.AddIncidentTimelineEntryParams
}

func (s *quietStore) GetIncidentEnvironmentNotifies(context.Context, uuid.UUID) (bool, error) {
	return true, nil
}
func (s *quietStore) GetIncidentMuted(context.Context, uuid.UUID) (bool, error) { return false, nil }
func (s *quietStore) GetIncidentQuiet(context.Context, uuid.UUID) (bool, error) { return s.quiet, nil }
func (s *quietStore) SetIncidentMuted(context.Context, db.SetIncidentMutedParams) error {
	return nil
}
func (s *quietStore) FindActiveMuteForIncident(context.Context, db.FindActiveMuteForIncidentParams) (db.Mute, error) {
	return db.Mute{}, pgx.ErrNoRows
}
func (s *quietStore) AddIncidentTimelineEntry(_ context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error) {
	s.entries = append(s.entries, arg)
	return db.IncidentTimeline{}, nil
}

type countingJobs struct{ inserted []river.JobArgs }

func (j *countingJobs) InsertTx(_ context.Context, _ pgx.Tx, args river.JobArgs, _ *river.InsertOpts) (*rivertype.JobInsertResult, error) {
	j.inserted = append(j.inserted, args)
	return &rivertype.JobInsertResult{}, nil
}

// TestQuietIncidentIsNotNotified: while a person has quieted an Incident none
// of its transitions is sent; each is recorded as not notified with the reason
// quiet. Once the quiet ends the next transition is sent.
func TestQuietIncidentIsNotNotified(t *testing.T) {
	ctx := context.Background()
	id, at := uuid.New(), time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	for _, kind := range []NotificationKind{NotifyResolved, NotifyReopened, NotifySeverityRaised, NotifyOpened} {
		quiet, jobs := &quietStore{quiet: true}, &countingJobs{}
		if err := notifyIncident(ctx, quiet, jobs, nil, IncidentChange{ID: id, Kind: kind, At: at}); err != nil {
			t.Fatal(err)
		}
		if len(jobs.inserted) != 0 {
			t.Errorf("%s: a quiet Incident enqueued %d notifications", kind, len(jobs.inserted))
		}
		if len(quiet.entries) != 1 || quiet.entries[0].Kind != "not_notified" || string(quiet.entries[0].Payload) != `{"reason":"quiet","notification":"`+string(kind)+`"}` {
			t.Errorf("%s: timeline = %+v, want one not_notified entry with the reason quiet", kind, quiet.entries)
		}
	}

	loud, jobs := &quietStore{}, &countingJobs{}
	if err := notifyIncident(ctx, loud, jobs, nil, IncidentChange{ID: id, Kind: NotifySeverityRaised, At: at}); err != nil {
		t.Fatal(err)
	}
	if len(jobs.inserted) != 1 || len(loud.entries) != 0 {
		t.Fatalf("an Incident that is not quiet: %d notifications, %d entries, want 1 and 0", len(jobs.inserted), len(loud.entries))
	}
}
