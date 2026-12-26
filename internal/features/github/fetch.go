package github

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/releases"
)

// Filling the commits CI did not send. A release whose head commit and
// previous head commit are known (from POST /v1/releases or a deploy) but
// that has no commits gets them from GitHub's compare of the range, when its
// project has a GitHub connection. The job is periodic and bounded: a few
// releases per run, each tried at most MaxFetchAttempts times with a doubling
// wait, the state kept in release_commit_fetches.
const (
	// FetchInterval is how often the job runs.
	FetchInterval = 2 * time.Minute
	// FetchBatch is the most releases one run fetches.
	FetchBatch = 10
	// MaxFetchAttempts is how often a release's range is tried.
	MaxFetchAttempts = 6
	// FetchWindow is how old a release may be and still be fetched.
	FetchWindow = 30 * 24 * time.Hour
	firstRetry  = 5 * time.Minute
)

// Fetcher fills releases' commits from GitHub.
type Fetcher struct {
	app    *App
	pool   *pgxpool.Pool
	logger *slog.Logger
	now    func() time.Time
}

// NewFetcher returns the Fetcher over app and the Postgres pool.
func NewFetcher(app *App, pool *pgxpool.Pool, logger *slog.Logger) *Fetcher {
	return &Fetcher{app: app, pool: pool, logger: logger, now: time.Now}
}

type pending struct {
	release, project uuid.UUID
	version          string
	head, base       string
	attempts         int
	conn             Connection
}

// Run fetches the commits of up to FetchBatch releases that are due.
func (f *Fetcher) Run(ctx context.Context) error {
	now := f.now().UTC()
	rows, err := f.pool.Query(ctx, `
		SELECT r.id, r.project_id, r.version, r.commit, r.previous_commit, COALESCE(x.attempts, 0),
			c.installation_id, c.owner, c.repo
		FROM releases r
		JOIN repository_connections c ON c.project_id = r.project_id AND c.provider = $1
		LEFT JOIN release_commit_fetches x ON x.release_id = r.id
		WHERE r.commit <> '' AND r.previous_commit <> '' AND r.commit <> r.previous_commit AND r.commit_count = 0
		  AND r.first_seen > $2
		  AND (x.release_id IS NULL OR (NOT x.done AND x.attempts < $3 AND x.next_attempt_at <= $4))
		ORDER BY r.first_seen DESC LIMIT $5`, Provider, now.Add(-FetchWindow), MaxFetchAttempts, now, FetchBatch)
	if err != nil {
		return fmt.Errorf("github: due releases: %w", err)
	}
	var due []pending
	for rows.Next() {
		var p pending
		if err := rows.Scan(&p.release, &p.project, &p.version, &p.head, &p.base, &p.attempts, &p.conn.InstallationID, &p.conn.Owner, &p.conn.Repo); err != nil {
			rows.Close()
			return fmt.Errorf("github: due releases: %w", err)
		}
		p.conn.ProjectID = p.project
		due = append(due, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("github: due releases: %w", err)
	}
	for _, p := range due {
		err := f.fetch(ctx, p)
		if err == nil {
			continue
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		f.logger.WarnContext(ctx, "github: fetch release commits failed", "release_id", p.release, "attempt", p.attempts+1, "error", err)
		wait := firstRetry << p.attempts
		if _, err := f.pool.Exec(ctx, `
			INSERT INTO release_commit_fetches (release_id, attempts, next_attempt_at, last_error, updated_at) VALUES ($1, 1, $2, $3, now())
			ON CONFLICT (release_id) DO UPDATE SET attempts = release_commit_fetches.attempts + 1, next_attempt_at = EXCLUDED.next_attempt_at,
				last_error = EXCLUDED.last_error, updated_at = now()`,
			p.release, f.now().UTC().Add(wait), cutError(err)); err != nil {
			return fmt.Errorf("github: record fetch: %w", err)
		}
	}
	return nil
}

func cutError(err error) string {
	s := err.Error()
	if len(s) > 500 {
		s = s[:500]
	}
	return s
}

// fetch reads one release's range and stores its commits.
func (f *Fetcher) fetch(ctx context.Context, p pending) error {
	commits, err := f.app.Compare(ctx, p.conn.InstallationID, p.conn.Owner, p.conn.Repo, p.base, p.head)
	if errors.Is(err, ErrNotFound) {
		// The range is not in the connected repository: nothing to retry.
		return f.done(ctx, p.release, "range not found in "+p.conn.Owner+"/"+p.conn.Repo)
	}
	if err != nil {
		return err
	}
	in := releases.Input{Version: p.version}
	for _, c := range commits {
		files := make([]releases.File, 0, len(c.Files))
		for _, fl := range c.Files {
			if len(files) == releases.MaxFilesPerCommit {
				break
			}
			files = append(files, releases.File{Path: fl.Path, Change: fl.Change})
		}
		in.Commits = append(in.Commits, releases.Commit{
			SHA: c.SHA, Repository: c.Repository, Message: c.Message, AuthorName: c.AuthorName, AuthorEmail: c.AuthorEmail, CommittedAt: c.CommittedAt, Files: files,
		})
	}
	// The same normalising and bounds as commits CI sends.
	if err := releases.Validate(&in); err != nil {
		return f.done(ctx, p.release, err.Error())
	}
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	for i, c := range in.Commits {
		raw, err := json.Marshal(c.Files)
		if err != nil {
			return err
		}
		if err := q.UpsertReleaseCommit(ctx, db.UpsertReleaseCommitParams{
			ReleaseID: p.release, Sha: c.SHA, Position: int32(i), Repository: c.Repository, Message: c.Message,
			AuthorName: c.AuthorName, AuthorEmail: c.AuthorEmail, CommittedAt: c.CommittedAt, Files: raw,
		}); err != nil {
			return fmt.Errorf("store commit %s: %w", c.SHA, err)
		}
	}
	if _, err := q.RefreshReleaseCommitCount(ctx, p.release); err != nil {
		return fmt.Errorf("commit count: %w", err)
	}
	if err := markDone(ctx, tx, p.release, ""); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (f *Fetcher) done(ctx context.Context, release uuid.UUID, why string) error {
	return markDone(ctx, f.pool, release, why)
}

func markDone(ctx context.Context, q DB, release uuid.UUID, why string) error {
	_, err := q.Exec(ctx, `
		INSERT INTO release_commit_fetches (release_id, attempts, done, last_error, updated_at) VALUES ($1, 1, true, $2, now())
		ON CONFLICT (release_id) DO UPDATE SET attempts = release_commit_fetches.attempts + 1, done = true, last_error = EXCLUDED.last_error, updated_at = now()`,
		release, why)
	if err != nil {
		return fmt.Errorf("github: record fetch: %w", err)
	}
	return nil
}

// FetchArgs is the periodic job that fills release commits from GitHub.
type FetchArgs struct{}

// Kind is the job kind.
func (FetchArgs) Kind() string { return "github.release_commits" }

// FetchWorker works FetchArgs.
type FetchWorker struct {
	river.WorkerDefaults[FetchArgs]
	fetcher *Fetcher
}

// NewFetchWorker returns the worker.
func NewFetchWorker(f *Fetcher) *FetchWorker { return &FetchWorker{fetcher: f} }

// Work runs one fetch pass.
func (w *FetchWorker) Work(ctx context.Context, _ *river.Job[FetchArgs]) error {
	return w.fetcher.Run(ctx)
}
