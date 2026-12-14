package releases

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// Adoption (ADR 0026) is the share of an app's traffic, and of its running
// instances, a release serves in one environment. Servers roll out
// gradually and run canaries, so the bar is a majority, not a small share:
//
//   - adopted: the release served at least AdoptedShare of the app's
//     requests in the environment over the last AdoptionWindow, or runs on
//     more than half of the app's live instances there;
//   - replaced: it was adopted and now serves under ReplacedShare;
//   - low_adoption: otherwise (new, a canary, or on its way out).
//
// A minute job (AdoptionArgs) stages every release environment data named
// in the last CandidateWindow from api_releases_1m and app_instances.

// Adoption stages (release_environments.stage).
const (
	StageLowAdoption = "low_adoption"
	StageAdopted     = "adopted"
	StageReplaced    = "replaced"
)

// Adoption thresholds and windows.
const (
	AdoptedShare  = 0.5
	ReplacedShare = 0.05
	// AdoptionWindow is the traffic adoption is measured over.
	AdoptionWindow = 15 * time.Minute
	// CandidateWindow bounds the job to release environments seen recently.
	CandidateWindow = 24 * time.Hour
	// LiveWindow is how recently an instance must have sent a heartbeat to
	// count as live: SDKs beat every 60 seconds and one missed beat is
	// tolerated (query.ReportingWindow).
	LiveWindow = 2 * time.Minute
	// AdoptionInterval is how often the job runs.
	AdoptionInterval = time.Minute
)

// Traffic is what adoption is judged on for one release in one app
// environment.
type Traffic struct {
	// Requests the release served in the window, and AppRequests every
	// release of the app (records without a release included) served there.
	Requests, AppRequests uint64
	// Instances is the live instances running the release, LiveInstances
	// all live instances of the app in the environment.
	Instances, LiveInstances int
}

// StageState is a release environment's stage and when it was adopted and
// replaced.
type StageState struct {
	Stage      string
	Adoption   float64 // share of requests, 0..1
	AdoptedAt  *time.Time
	ReplacedAt *time.Time
}

// Share is the release's share of the app's requests; 0 without traffic.
func (t Traffic) Share() float64 {
	if t.AppRequests == 0 {
		return 0
	}
	return math.Min(1, float64(t.Requests)/float64(t.AppRequests))
}

// majority reports whether the release runs on more than half of the live
// instances.
func (t Traffic) majority() bool {
	return t.LiveInstances > 0 && t.Instances*2 > t.LiveInstances
}

// NextStage stages a release from its traffic at now, given its current
// state. Without any request or live instance of the app in the window
// there is nothing to judge and the state is kept. A release adopted again
// after being replaced (a rollback) loses its replaced_at.
func NextStage(cur StageState, t Traffic, now time.Time) StageState {
	if t.AppRequests == 0 && t.LiveInstances == 0 {
		return cur
	}
	share := t.Share()
	next := StageState{Stage: cur.Stage, Adoption: share, AdoptedAt: cur.AdoptedAt, ReplacedAt: cur.ReplacedAt}
	at := now.UTC()
	switch {
	case share >= AdoptedShare || t.majority():
		next.Stage, next.ReplacedAt = StageAdopted, nil
		if next.AdoptedAt == nil {
			next.AdoptedAt = &at
		}
	case cur.AdoptedAt != nil && share < ReplacedShare:
		next.Stage = StageReplaced
		if next.ReplacedAt == nil {
			next.ReplacedAt = &at
		}
	default:
		next.Stage, next.ReplacedAt = StageLowAdoption, nil
	}
	return next
}

// changed reports whether next differs from cur enough to write: the stage,
// a timestamp, or the share by at least a tenth of a point.
func changed(cur, next StageState) bool {
	return cur.Stage != next.Stage || !sameTime(cur.AdoptedAt, next.AdoptedAt) || !sameTime(cur.ReplacedAt, next.ReplacedAt) ||
		math.Abs(cur.Adoption-next.Adoption) >= 0.001
}

func sameTime(a, b *time.Time) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Equal(*b)
}

// Adoption stages release environments.
type Adoption struct {
	pg     db.DBTX
	ch     driver.Conn
	logger *slog.Logger
	now    func() time.Time
}

// NewAdoption returns the adoption job over Postgres and ClickHouse.
func NewAdoption(pg db.DBTX, ch driver.Conn, logger *slog.Logger) *Adoption {
	return &Adoption{pg: pg, ch: ch, logger: logger, now: time.Now}
}

type appEnv struct {
	app uuid.UUID
	env string
}

type appEnvRelease struct {
	appEnv
	release string
}

// Run stages every release environment seen in the last CandidateWindow.
// It reads one ClickHouse aggregate and one instance count for all of them.
func (a *Adoption) Run(ctx context.Context) error {
	now := a.now().UTC()
	q := db.New(a.pg)
	cands, err := q.ListAdoptionCandidates(ctx, now.Add(-CandidateWindow))
	if err != nil {
		return fmt.Errorf("releases: adoption candidates: %w", err)
	}
	if len(cands) == 0 {
		return nil
	}
	projects := map[uuid.UUID]bool{}
	apps := map[uuid.UUID]bool{}
	for _, c := range cands {
		projects[c.ProjectID], apps[c.AppID] = true, true
	}
	requests, appRequests, err := a.traffic(ctx, keys(projects), now)
	if err != nil {
		return err
	}
	live, err := q.CountLiveInstancesByRelease(ctx, db.CountLiveInstancesByReleaseParams{AppIds: keys(apps), Since: now.Add(-LiveWindow)})
	if err != nil {
		return fmt.Errorf("releases: live instances: %w", err)
	}
	instances, appInstances := map[appEnvRelease]int{}, map[appEnv]int{}
	for _, l := range live {
		k := appEnv{l.AppID, l.Environment}
		instances[appEnvRelease{k, l.Release}] += int(l.Instances)
		appInstances[k] += int(l.Instances)
	}
	var firstErr error
	for _, c := range cands {
		k := appEnv{c.AppID, c.Environment}
		kr := appEnvRelease{k, c.Version}
		cur := StageState{Stage: c.Stage, Adoption: c.Adoption, AdoptedAt: c.AdoptedAt, ReplacedAt: c.ReplacedAt}
		next := NextStage(cur, Traffic{
			Requests: requests[kr], AppRequests: appRequests[k],
			Instances: instances[kr], LiveInstances: appInstances[k],
		}, now)
		if !changed(cur, next) {
			continue
		}
		if err := q.SetReleaseStage(ctx, db.SetReleaseStageParams{
			ReleaseID: c.ReleaseID, Environment: c.Environment, Stage: next.Stage, Adoption: next.Adoption,
			AdoptedAt: next.AdoptedAt, ReplacedAt: next.ReplacedAt,
		}); err != nil {
			a.logger.ErrorContext(ctx, "releases: set stage failed", "release_id", c.ReleaseID, "environment", c.Environment, "error", err)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if next.Stage != cur.Stage {
			a.logger.InfoContext(ctx, "release stage changed", "project_id", c.ProjectID, "app_id", c.AppID, "environment", c.Environment,
				"release", c.Version, "from", cur.Stage, "to", next.Stage, "share", next.Adoption)
		}
	}
	return firstErr
}

// traffic reads the requests per release and per app environment of the
// projects over the last AdoptionWindow, the current minute included.
func (a *Adoption) traffic(ctx context.Context, projects []uuid.UUID, now time.Time) (map[appEnvRelease]uint64, map[appEnv]uint64, error) {
	from := now.Truncate(time.Minute).Add(-AdoptionWindow)
	rows, err := a.ch.Query(ctx, `
		SELECT app_id, environment, release, sum(requests)
		FROM api_releases_1m
		WHERE project_id IN ? AND bucket >= ?
		GROUP BY app_id, environment, release`, projects, from)
	if err != nil {
		return nil, nil, fmt.Errorf("releases: adoption traffic: %w", err)
	}
	defer func() { _ = rows.Close() }()
	byRelease, byApp := map[appEnvRelease]uint64{}, map[appEnv]uint64{}
	for rows.Next() {
		var (
			k appEnvRelease
			n uint64
		)
		if err := rows.Scan(&k.app, &k.env, &k.release, &n); err != nil {
			return nil, nil, fmt.Errorf("releases: adoption traffic: %w", err)
		}
		byRelease[k] += n
		byApp[k.appEnv] += n
	}
	return byRelease, byApp, rows.Err()
}

func keys(m map[uuid.UUID]bool) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// AdoptionArgs is the periodic job that stages release environments.
type AdoptionArgs struct{}

// Kind is the job kind.
func (AdoptionArgs) Kind() string { return "releases.adoption" }

// AdoptionWorker works AdoptionArgs.
type AdoptionWorker struct {
	river.WorkerDefaults[AdoptionArgs]
	adoption *Adoption
}

// NewAdoptionWorker returns the adoption worker.
func NewAdoptionWorker(a *Adoption) *AdoptionWorker { return &AdoptionWorker{adoption: a} }

// Work runs one adoption pass.
func (w *AdoptionWorker) Work(ctx context.Context, _ *river.Job[AdoptionArgs]) error {
	return w.adoption.Run(ctx)
}
