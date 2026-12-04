package alerts

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// IngestHealth tells whether APILens's own ingest is in trouble for a
// project (rejections or backpressure in the last few minutes). While it is,
// silence is not the app's fault: Traffic drop and uptime Alerts are held
// back. *ingest.ValkeyStats satisfies it; without one nothing is held back.
type IngestHealth interface {
	Degraded(ctx context.Context, projectID uuid.UUID, now time.Time) (bool, error)
}

// degradedProjects caches the answers of one run. A project whose health
// cannot be read is judged healthy: an unreadable signal is no reason to
// stay quiet about a real outage.
type degradedProjects struct {
	ctx    context.Context
	health IngestHealth
	now    time.Time
	warn   func(msg string, args ...any)
	known  map[uuid.UUID]bool
}

func newDegradedProjects(ctx context.Context, health IngestHealth, now time.Time, warn func(msg string, args ...any)) *degradedProjects {
	return &degradedProjects{ctx: ctx, health: health, now: now, warn: warn, known: map[uuid.UUID]bool{}}
}

func (d *degradedProjects) has(project uuid.UUID) bool {
	if d.health == nil {
		return false
	}
	if v, ok := d.known[project]; ok {
		return v
	}
	v, err := d.health.Degraded(d.ctx, project, d.now)
	if err != nil {
		d.warn("alerts: ingest health unavailable; not holding back", "project_id", project, "error", err)
		v = false
	}
	d.known[project] = v
	return v
}
