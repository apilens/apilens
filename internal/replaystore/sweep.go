package replaystore

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river"
)

// Retention. ClickHouse drops the rows of old segments by TTL; nothing drops
// their objects. Sweep deletes every day prefix older than the retention
// period, one day late: a segment's row lives until its first event is
// `days` old, so its object must not go before that.

// SweepInterval is how often the retention job runs.
const SweepInterval = 24 * time.Hour

// sweepTimeout bounds one run: a first run over a long backlog deletes a
// request per object.
const sweepTimeout = 2 * time.Hour

// Sweep deletes the objects of days that ended more than days ago and
// returns how many objects it deleted. Names in the store that are not a
// project id or a day are left alone.
func Sweep(ctx context.Context, store Store, days int, now time.Time) (int, error) {
	// A day is kept while any segment of it can still have its row.
	cutoff := now.UTC().AddDate(0, 0, -days-1).Format(dayLayout)
	projects, err := store.Children(ctx, "")
	if err != nil {
		return 0, err
	}
	// One prefix that cannot be deleted (a hold, a permission) must not keep
	// every later project past its retention: the failures are returned
	// together once every project was tried.
	deleted := 0
	var errs []error
	for _, p := range projects {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		if _, err := uuid.Parse(p); err != nil {
			continue
		}
		dayNames, err := store.Children(ctx, p+"/")
		if err != nil {
			errs = append(errs, fmt.Errorf("replaystore: sweep %s: %w", p, err))
			continue
		}
		for _, d := range dayNames {
			if _, err := time.Parse(dayLayout, d); err != nil || d >= cutoff {
				continue
			}
			n, err := store.DeletePrefix(ctx, p+"/"+d+"/")
			deleted += n
			if err != nil {
				errs = append(errs, fmt.Errorf("replaystore: sweep %s/%s: %w", p, d, err))
			}
		}
	}
	return deleted, errors.Join(errs...)
}

// SweepArgs is the daily job that deletes replay objects past
// retention.rum_replays.
type SweepArgs struct{}

// Kind implements river.JobArgs.
func (SweepArgs) Kind() string { return "replay.sweep_objects" }

// SweepWorker works SweepArgs.
type SweepWorker struct {
	river.WorkerDefaults[SweepArgs]
	store  Store
	days   int
	logger *slog.Logger
	now    func() time.Time
}

// NewSweepWorker returns the retention worker: objects older than days are
// deleted.
func NewSweepWorker(store Store, days int, logger *slog.Logger) *SweepWorker {
	if logger == nil {
		logger = slog.Default()
	}
	return &SweepWorker{store: store, days: days, logger: logger, now: time.Now}
}

// Timeout leaves room for a long backlog.
func (*SweepWorker) Timeout(*river.Job[SweepArgs]) time.Duration { return sweepTimeout }

// Work implements river.Worker.
func (w *SweepWorker) Work(ctx context.Context, _ *river.Job[SweepArgs]) error {
	n, err := Sweep(ctx, w.store, w.days, w.now())
	if n > 0 {
		w.logger.InfoContext(ctx, "replay objects past retention deleted", "objects", n, "retention_days", w.days)
	}
	return err
}
