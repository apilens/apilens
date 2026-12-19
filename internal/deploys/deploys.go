// Package deploys infers Deploys from request telemetry. The first
// request carrying a new (release, commit) pair, per project, environment
// and app, is a Deploy; explicit reports in api_deploys merge into it. The
// Postgres rows are the durable state, ordered by first-seen time, never by
// the release's name.
package deploys

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
)

// Interval is how often the inference job runs.
const Interval = time.Minute

// Retention is how long a Deploy is kept after it was last seen.
const Retention = 400 * 24 * time.Hour

const (
	// overlap is how far each run re-reads behind the last one, for rows
	// still in the sink's batches. Re-reading is idempotent.
	overlap = 10 * time.Minute
	// rollbackGap is how long a replaced Release must be absent before it
	// serving again is a Rollback.
	rollbackGap = 10 * time.Minute
	// reportLookback is how long a report is retried against Deploys not yet
	// inferred; after reportGrace an unmatched report becomes a Deploy itself.
	reportLookback = 26 * time.Hour
	reportGrace    = time.Hour
)

// Source of a Deploy.
const (
	SourceInferred = "inferred"
	SourceReported = "reported"
	SourceBoth     = "both"
)

// Options configure an Inferrer.
type Options struct {
	// Now is the clock; time.Now when nil.
	Now func() time.Time
}

// Inferrer writes the Deploys of every project.
type Inferrer struct {
	pool   *pgxpool.Pool
	ch     driver.Conn
	logger *slog.Logger
	now    func() time.Time
}

// New returns an Inferrer over the Postgres pool and the ClickHouse connection.
func New(pool *pgxpool.Pool, conn driver.Conn, logger *slog.Logger, opts Options) *Inferrer {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Inferrer{pool: pool, ch: conn, logger: logger, now: opts.Now}
}

type pair struct {
	project, app        uuid.UUID
	environment         string
	release, commit     string
	firstSeen, lastSeen time.Time
}

type report struct {
	project, app    uuid.UUID
	environment     string
	release, commit string
	url             string
	deployedAt      time.Time
	receivedAt      time.Time
}

// Run reads the request telemetry since the last run (all retained telemetry
// on the first) into Deploys, merges explicit reports into them, and drops
// Deploys past their retention.
func (i *Inferrer) Run(ctx context.Context) error {
	now := i.now().UTC()
	tx, err := i.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("deploys: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('deploys.infer', 0))`); err != nil {
		return fmt.Errorf("deploys: lock: %w", err)
	}

	var through *time.Time
	err = tx.QueryRow(ctx, `SELECT synced_through FROM deploy_inference_state`).Scan(&through)
	if err != nil && err != pgx.ErrNoRows {
		return fmt.Errorf("deploys: state: %w", err)
	}
	from, reportsFrom := now.Add(-Retention), now.Add(-Retention)
	if through != nil {
		from, reportsFrom = through.Add(-overlap), now.Add(-reportLookback)
	}

	pairs, err := i.readPairs(ctx, from, now)
	if err != nil {
		return err
	}
	returns, err := i.readReturns(ctx, tx, pairs, from, now)
	if err != nil {
		return err
	}
	touched := map[uuid.UUID]bool{}
	for _, p := range pairs {
		inserted, err := upsertInferred(ctx, tx, p)
		if err != nil {
			return err
		}
		if inserted {
			touched[p.project] = true
		}
	}
	for _, r := range returns {
		inserted, err := insertRollback(ctx, tx, r)
		if err != nil {
			return err
		}
		if inserted {
			touched[r.project] = true
		}
	}
	reports, err := i.readReports(ctx, reportsFrom)
	if err != nil {
		return err
	}
	for _, r := range reports {
		inserted, err := mergeReport(ctx, tx, r, now)
		if err != nil {
			return err
		}
		if inserted {
			touched[r.project] = true
		}
	}
	for project := range touched {
		if err := linkPrevious(ctx, tx, project); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM deploys WHERE last_seen < $1`, now.Add(-Retention)); err != nil {
		return fmt.Errorf("deploys: retention: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO deploy_inference_state (singleton, synced_through) VALUES (true, $1)
		ON CONFLICT (singleton) DO UPDATE SET synced_through = EXCLUDED.synced_through`, now); err != nil {
		return fmt.Errorf("deploys: state: %w", err)
	}
	return tx.Commit(ctx)
}

func (i *Inferrer) readPairs(ctx context.Context, from, to time.Time) ([]pair, error) {
	rows, err := i.ch.Query(ctx, `
		SELECT project_id, app_id, environment, release, commit, min(timestamp), max(timestamp)
		FROM api_requests
		WHERE timestamp >= ? AND timestamp < ? AND (release != '' OR commit != '')
		GROUP BY project_id, app_id, environment, release, commit`, from, to)
	if err != nil {
		return nil, fmt.Errorf("deploys: read requests: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []pair
	for rows.Next() {
		var p pair
		if err := rows.Scan(&p.project, &p.app, &p.environment, &p.release, &p.commit, &p.firstSeen, &p.lastSeen); err != nil {
			return nil, fmt.Errorf("deploys: read requests: %w", err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// returned is a Release serving again after rollbackGap without a request;
// it is a Rollback when another Release replaced it meanwhile.
type returned struct {
	project, app    uuid.UUID
	environment     string
	release, commit string
	at              time.Time
}

// readReturns finds the Releases that served again after rollbackGap: within
// the minutes read, and against the last time the stored Deploy was seen for a
// Release whose first request in the window is after that. It must run before
// the pairs are written, as that moves last_seen.
func (i *Inferrer) readReturns(ctx context.Context, tx pgx.Tx, pairs []pair, from, to time.Time) ([]returned, error) {
	rows, err := i.ch.Query(ctx, `
		SELECT project_id, app_id, environment, release, commit, first FROM (
			SELECT project_id, app_id, environment, release, commit, ts, first,
				lagInFrame(ts) OVER (PARTITION BY project_id, app_id, environment, release, commit ORDER BY ts
					ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS prev
			FROM (
				SELECT project_id, app_id, environment, release, commit, toStartOfMinute(timestamp) AS ts, min(timestamp) AS first
				FROM api_requests
				WHERE timestamp >= ? AND timestamp < ? AND (release != '' OR commit != '')
				GROUP BY project_id, app_id, environment, release, commit, ts))
		WHERE toUnixTimestamp(prev) > 0 AND toUnixTimestamp(ts) - toUnixTimestamp(prev) >= ?
		ORDER BY ts`, from, to, int64(rollbackGap/time.Second))
	if err != nil {
		return nil, fmt.Errorf("deploys: read returns: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []returned
	for rows.Next() {
		var r returned
		if err := rows.Scan(&r.project, &r.app, &r.environment, &r.release, &r.commit, &r.at); err != nil {
			return nil, fmt.Errorf("deploys: read returns: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, p := range pairs {
		var lastSeen time.Time
		err := tx.QueryRow(ctx, `SELECT last_seen FROM deploys
			WHERE project_id = $1 AND app_id = $2 AND environment = $3 AND release = $4 AND commit = $5 AND NOT rollback`,
			p.project, p.app, p.environment, p.release, p.commit).Scan(&lastSeen)
		if err == pgx.ErrNoRows {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("deploys: read last seen: %w", err)
		}
		if p.firstSeen.Sub(lastSeen) >= rollbackGap {
			out = append(out, returned{p.project, p.app, p.environment, p.release, p.commit, p.firstSeen})
		}
	}
	sort.SliceStable(out, func(a, b int) bool { return out[a].at.Before(out[b].at) })
	return out, nil
}

// insertRollback records a returned Release as a Rollback Deploy when a
// Deploy of another Release of the app and environment came after the
// Release was last deployed, whether first or as a Rollback. It reports
// whether a row was written.
func insertRollback(ctx context.Context, tx pgx.Tx, r returned) (bool, error) {
	var inserted bool
	err := tx.QueryRow(ctx, `
		INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source, rollback)
		SELECT $1, $2, $3, $4, $5, $6, $6, 'inferred', true
		WHERE EXISTS (SELECT 1 FROM deploys o WHERE o.project_id = $1 AND o.app_id = $2 AND o.environment = $3
				AND (o.release, o.commit) <> ($4, $5) AND o.first_seen < $6
				AND o.first_seen > (SELECT max(first_seen) FROM deploys s
					WHERE s.project_id = $1 AND s.app_id = $2 AND s.environment = $3 AND s.release = $4 AND s.commit = $5 AND s.first_seen < $6))
		ON CONFLICT (project_id, app_id, environment, release, commit, first_seen) WHERE rollback DO NOTHING
		RETURNING true`, r.project, r.app, r.environment, r.release, r.commit, r.at).Scan(&inserted)
	if err != nil && err != pgx.ErrNoRows {
		return false, fmt.Errorf("deploys: write rollback: %w", err)
	}
	return inserted, nil
}

func (i *Inferrer) readReports(ctx context.Context, since time.Time) ([]report, error) {
	rows, err := i.ch.Query(ctx, `
		SELECT project_id, app_id, environment, release, commit, url, deployed_at, received_at
		FROM api_deploys WHERE received_at >= ? ORDER BY received_at, deployed_at`, since)
	if err != nil {
		return nil, fmt.Errorf("deploys: read reports: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []report
	for rows.Next() {
		var r report
		if err := rows.Scan(&r.project, &r.app, &r.environment, &r.release, &r.commit, &r.url, &r.deployedAt, &r.receivedAt); err != nil {
			return nil, fmt.Errorf("deploys: read reports: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// upsertInferred records a pair, reporting whether it is a new Deploy. A
// Deploy only a report knew of takes the telemetry's first-seen time and
// becomes both.
func upsertInferred(ctx context.Context, tx pgx.Tx, p pair) (bool, error) {
	var inserted bool
	err := tx.QueryRow(ctx, `
		INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source)
		SELECT id, $2, $3, $4, $5, $6, $7, 'inferred' FROM projects WHERE id = $1 AND deleted_at IS NULL
		ON CONFLICT (project_id, app_id, environment, release, commit) WHERE NOT rollback DO UPDATE SET
			first_seen = CASE WHEN deploys.source = 'reported' THEN EXCLUDED.first_seen ELSE LEAST(deploys.first_seen, EXCLUDED.first_seen) END,
			last_seen  = GREATEST(deploys.last_seen, EXCLUDED.last_seen),
			source     = CASE WHEN deploys.source = 'reported' THEN 'both' ELSE deploys.source END
		RETURNING (xmax = 0)`, p.project, p.app, p.environment, p.release, p.commit, p.firstSeen, p.lastSeen).Scan(&inserted)
	if err == pgx.ErrNoRows {
		return false, nil // the project is gone
	}
	if err != nil {
		return false, fmt.Errorf("deploys: write deploy: %w", err)
	}
	return inserted, nil
}

// mergeReport adds a report's exact time and URL to the Deploys it matches:
// the same environment and release, the same commit unless the report names
// none, and the report's app, or every app of a project-wide report. A report
// older than reportGrace that matches nothing becomes a reported Deploy.
func mergeReport(ctx context.Context, tx pgx.Tx, r report, now time.Time) (bool, error) {
	tag, err := tx.Exec(ctx, `
		UPDATE deploys SET reported_at = $6, url = CASE WHEN $7 <> '' THEN $7 ELSE url END,
			source = CASE WHEN source = 'inferred' THEN 'both' ELSE source END
		WHERE NOT rollback AND project_id = $1 AND environment = $2 AND release = $3
			AND ($4 = '' OR commit = $4) AND ($5 = '00000000-0000-0000-0000-000000000000'::uuid OR app_id = $5)`,
		r.project, r.environment, r.release, r.commit, r.app, r.deployedAt, r.url)
	if err != nil {
		return false, fmt.Errorf("deploys: merge report: %w", err)
	}
	if tag.RowsAffected() > 0 || now.Sub(r.receivedAt) < reportGrace {
		return false, nil
	}
	var inserted bool
	err = tx.QueryRow(ctx, `
		INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source, url, reported_at)
		SELECT id, $2, $3, $4, $5, $6, $6, 'reported', $7, $6 FROM projects WHERE id = $1 AND deleted_at IS NULL
		ON CONFLICT (project_id, app_id, environment, release, commit) WHERE NOT rollback DO NOTHING
		RETURNING true`, r.project, r.app, r.environment, r.release, r.commit, r.deployedAt, r.url).Scan(&inserted)
	if err != nil && err != pgx.ErrNoRows {
		return false, fmt.Errorf("deploys: write reported deploy: %w", err)
	}
	return inserted, nil
}

// linkPrevious points every Deploy of the project at the Deploy of the same
// app and environment first seen right before it.
func linkPrevious(ctx context.Context, tx pgx.Tx, project uuid.UUID) error {
	_, err := tx.Exec(ctx, `
		UPDATE deploys d SET previous_id = x.prev
		FROM (SELECT id, lag(id) OVER (PARTITION BY app_id, environment ORDER BY first_seen, id) AS prev
			FROM deploys WHERE project_id = $1) x
		WHERE d.id = x.id AND d.previous_id IS DISTINCT FROM x.prev`, project)
	if err != nil {
		return fmt.Errorf("deploys: link previous: %w", err)
	}
	return nil
}

// Args is the periodic job that infers Deploys.
type Args struct{}

// Kind is the job kind.
func (Args) Kind() string { return "deploys.infer" }

// Worker works Args.
type Worker struct {
	river.WorkerDefaults[Args]
	inferrer *Inferrer
}

// NewWorker returns the inference worker.
func NewWorker(i *Inferrer) *Worker { return &Worker{inferrer: i} }

// Work runs one inference.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error { return w.inferrer.Run(ctx) }
