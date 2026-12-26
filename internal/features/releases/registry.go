package releases

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"golang.org/x/sync/singleflight"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// A release exists as soon as its data arrives (ADR 0026): the ingest edge
// reports the (app, environment, release) of every batch it stores and the
// Registry creates the release and its environment row, or moves their last
// seen forward. Like environments (catalog.EnvironmentRegistry) none of it
// runs on the request path: Seen only checks an in-process throttle and
// hands the work to a goroutine, so one (project, app, environment,
// release) costs at most one Postgres write a minute per process however
// many records name it. Records are stored whether or not their release
// could be recorded.

// How a release was first found (releases.source).
const (
	SourceSDK    = "sdk"    // a request, log, span, heartbeat or RUM event named it
	SourceDeploy = "deploy" // POST /v1/deploys named it
	SourceAPI    = "api"    // a CI step sent it with POST /v1/releases
)

// SeenInterval bounds how often one process writes for one project, app,
// environment and release.
const SeenInterval = time.Minute

// maxThrottleKeys bounds the throttle map; past it the map starts over
// (each key then costs one extra write).
const maxThrottleKeys = 100_000

// Sighting is one (app, environment, release) a batch of data named.
type Sighting struct {
	// AppID is the app; uuid.Nil for a project-wide deploy.
	AppID       uuid.UUID
	Environment string
	Version     string
	// Commit is the head commit the data carried; "" when none.
	Commit string
	// DeployedAt is set for a deploy of the release to the environment: the
	// write is never throttled and moves first_deploy_at.
	DeployedAt time.Time
	// Source is SourceSDK unless set.
	Source string
}

// RegistryStore is the store subset the Registry needs; *db.Queries
// satisfies it.
type RegistryStore interface {
	TouchRelease(ctx context.Context, arg db.TouchReleaseParams) (db.TouchReleaseRow, error)
}

type seenKey struct {
	project, app uuid.UUID
	env, version string
}

// Registry records the releases ingest sees.
type Registry struct {
	store    RegistryStore
	logger   *slog.Logger
	interval time.Duration
	now      func() time.Time
	// run starts the background work of one Seen call.
	run func(func())

	group singleflight.Group

	mu   sync.Mutex
	seen map[seenKey]time.Time

	writes   *prometheus.CounterVec
	created  prometheus.Counter
	failures prometheus.Counter
	invalid  prometheus.Counter
}

// NewRegistry builds a Registry. reg may be nil.
func NewRegistry(store RegistryStore, logger *slog.Logger, reg prometheus.Registerer) *Registry {
	r := &Registry{
		store: store, logger: logger, interval: SeenInterval, now: time.Now,
		run:  func(f func()) { go f() },
		seen: map[seenKey]time.Time{},
		writes: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_release_writes_total",
			Help: "Postgres writes ingest made for releases, by kind (seen: data named a release; deploy: a deploy did). Data costs at most one per project, app, environment, release and minute per process.",
		}, []string{"kind"}),
		created: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "apilens_ingest_releases_created_total", Help: "Releases ingest created from the release names data carried.",
		}),
		failures: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "apilens_ingest_release_write_failures_total", Help: "Release writes that failed; the records were stored anyway.",
		}),
		invalid: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "apilens_ingest_releases_invalid_total", Help: "Release names ingest did not record: longer than 128 characters.",
		}),
	}
	for _, k := range []string{"seen", "deploy"} {
		r.writes.WithLabelValues(k)
	}
	if reg != nil {
		reg.MustRegister(r.writes, r.created, r.failures, r.invalid)
	}
	return r
}

// Seen records that data of the project named the sightings. It does not
// block: the writes run in the background, at most once per (app,
// environment, release) per SeenInterval, deploys always. Sightings without
// a version are ignored.
func (r *Registry) Seen(projectID uuid.UUID, sightings []Sighting) {
	if r == nil || len(sightings) == 0 {
		return
	}
	now := r.now()
	var due []Sighting
	r.mu.Lock()
	if len(r.seen) > maxThrottleKeys {
		r.seen = map[seenKey]time.Time{}
	}
	for _, s := range sightings {
		s.Version, s.Environment, s.Commit = strings.TrimSpace(s.Version), strings.TrimSpace(s.Environment), strings.TrimSpace(s.Commit)
		if s.Version == "" || s.Environment == "" {
			continue
		}
		if len(s.Version) > MaxVersionChars {
			r.invalid.Inc()
			continue
		}
		k := seenKey{projectID, s.AppID, s.Environment, s.Version}
		if s.DeployedAt.IsZero() {
			if last, ok := r.seen[k]; ok && now.Sub(last) < r.interval {
				continue
			}
		}
		r.seen[k] = now
		due = append(due, s)
	}
	r.mu.Unlock()
	if len(due) == 0 {
		return
	}
	r.run(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		for _, s := range due {
			r.record(ctx, projectID, s, now)
		}
	})
}

// record writes one sighting. Concurrent writes of the same key in this
// process share one round trip.
func (r *Registry) record(ctx context.Context, projectID uuid.UUID, s Sighting, now time.Time) {
	kind, seenAt := "seen", now.UTC()
	arg := db.TouchReleaseParams{
		ProjectID: projectID, Version: s.Version, Environment: s.Environment, Commit: s.Commit,
		Source: s.Source,
	}
	if arg.Source == "" {
		arg.Source = SourceSDK
	}
	if !s.DeployedAt.IsZero() {
		kind = "deploy"
		at := s.DeployedAt.UTC()
		if at.Before(seenAt) {
			seenAt = at
		}
		arg.DeployedAt = &at
	}
	arg.SeenAt = seenAt
	if s.AppID != uuid.Nil {
		app := s.AppID
		arg.AppID = &app
	}
	p := ParseColumns(s.Version)
	arg.SemverMajor, arg.SemverMinor, arg.SemverPatch, arg.SemverPrerelease, arg.SemverBuild = p.Major, p.Minor, p.Patch, p.Prerelease, p.Build

	key := strings.Join([]string{projectID.String(), s.AppID.String(), s.Environment, s.Version, kind}, "\x00")
	_, err, _ := r.group.Do(key, func() (any, error) {
		r.writes.WithLabelValues(kind).Inc()
		row, err := r.store.TouchRelease(ctx, arg)
		if err == nil && row.Created {
			r.created.Inc()
			r.logger.Info("release created from ingest", "project_id", projectID, "app_id", s.AppID, "environment", s.Environment, "release", s.Version, "source", arg.Source)
		}
		return nil, err
	})
	if err != nil {
		r.failures.Inc()
		r.logger.Warn("failed to record release", "project_id", projectID, "app_id", s.AppID, "environment", s.Environment, "release", s.Version, "error", err)
		// Try again on the next batch instead of a minute later.
		r.mu.Lock()
		delete(r.seen, seenKey{projectID, s.AppID, s.Environment, s.Version})
		r.mu.Unlock()
	}
}
