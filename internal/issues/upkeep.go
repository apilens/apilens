// Package issues keeps Issues: defects that keep recurring, one per app and
// Fingerprint across environments (ADR 0017). The Postgres rows are the
// durable state; the counts come from the ClickHouse error rollups
// (api_errors_1m), so listing Issues never re-hashes raw logs.
package issues

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
)

// Interval is how often the upkeep job runs.
const Interval = time.Minute

// DefaultSettle is how long after a minute ends the job waits before counting
// it, so rows still in the sink's batches are counted once.
const DefaultSettle = 2 * time.Minute

// AutoResolveAfter is how long an unresolved Issue may go without an
// occurrence before the system resolves it.
const AutoResolveAfter = 14 * 24 * time.Hour

// Source of an Issue.
const (
	SourceException = "exception"
	SourceResponse  = "response"
	// SourcePerformance is a finding of the performance detectors in a stored
	// trace (ADR 0018); see performance.go.
	SourcePerformance = "performance"
)

const maxTitleChars = 200

// Options configure an Upkeep.
type Options struct {
	// Now is the clock; time.Now when nil.
	Now func() time.Time
	// Settle is DefaultSettle when zero.
	Settle time.Duration
}

// Upkeep keeps the Issues of every project fresh.
type Upkeep struct {
	pool       *pgxpool.Pool
	ch         driver.Conn
	logger     *slog.Logger
	opts       Options
	backfilled bool
}

// New returns an Upkeep over the Postgres pool and the ClickHouse connection.
func New(pool *pgxpool.Pool, conn driver.Conn, logger *slog.Logger, opts Options) *Upkeep {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Settle == 0 {
		opts.Settle = DefaultSettle
	}
	return &Upkeep{pool: pool, ch: conn, logger: logger, opts: opts}
}

// Run backfills the Fingerprints of old rows (once per process, before any
// project is counted, so the first watermark of a project starts at its oldest
// backfilled minute) and then counts the minutes closed since each project's
// watermark into its Issues.
func (u *Upkeep) Run(ctx context.Context) error {
	if !u.backfilled {
		if err := u.Backfill(ctx); err != nil {
			return err
		}
		u.backfilled = true
	}
	rows, err := u.pool.Query(ctx, `SELECT id FROM projects WHERE deleted_at IS NULL`)
	if err != nil {
		return fmt.Errorf("issues: list projects: %w", err)
	}
	projects, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return fmt.Errorf("issues: list projects: %w", err)
	}
	var firstErr error
	for _, p := range projects {
		err := u.upkeepProject(ctx, p)
		if err == nil {
			err = u.autoResolve(ctx, p)
		}
		if err != nil {
			u.logger.ErrorContext(ctx, "issues: upkeep failed", "project_id", p, "error", err)
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

type group struct {
	source              string
	status              uint16
	app                 uuid.UUID
	environment         string
	fingerprint         string
	version             uint8
	occurrences         uint64
	firstSeen, lastSeen time.Time
}

type identity struct {
	app         uuid.UUID
	fingerprint string
	version     uint8
}

func (u *Upkeep) upkeepProject(ctx context.Context, project uuid.UUID) error {
	upTo := u.opts.Now().UTC().Add(-u.opts.Settle).Truncate(time.Minute)
	tx, err := u.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// One upkeep per project at a time, so a minute is never counted twice.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('issues.upkeep:' || $1::text, 0))`, project); err != nil {
		return err
	}
	var from time.Time
	err = tx.QueryRow(ctx, `SELECT synced_through FROM issue_upkeep_state WHERE project_id = $1`, project).Scan(&from)
	if err == pgx.ErrNoRows {
		var oldest time.Time
		if err := u.ch.QueryRow(ctx, `SELECT min(bucket) FROM api_errors_1m WHERE project_id = ? AND source IN ('exception', 'response')`, project).Scan(&oldest); err != nil {
			return fmt.Errorf("oldest bucket: %w", err)
		}
		// A project whose first findings are performance findings starts there.
		if oldest, err = u.oldestPerformance(ctx, project, oldest); err != nil {
			return err
		}
		if oldest.IsZero() || oldest.Unix() <= 0 {
			return nil // nothing fingerprinted yet
		}
		from = oldest.UTC()
	} else if err != nil {
		return err
	}
	if !from.Before(upTo) {
		return nil
	}

	rows, err := u.ch.Query(ctx, `
		SELECT any(source), max(status_code), app_id, environment, fingerprint, fingerprint_version, sum(occurrences), min(bucket), max(bucket)
		FROM api_errors_1m
		WHERE project_id = ? AND source IN ('exception', 'response') AND bucket >= ? AND bucket < ?
		GROUP BY app_id, environment, fingerprint, fingerprint_version`, project, from, upTo)
	if err != nil {
		return fmt.Errorf("read rollups: %w", err)
	}
	var groups []group
	for rows.Next() {
		var g group
		if err := rows.Scan(&g.source, &g.status, &g.app, &g.environment, &g.fingerprint, &g.version, &g.occurrences, &g.firstSeen, &g.lastSeen); err != nil {
			_ = rows.Close()
			return fmt.Errorf("read rollups: %w", err)
		}
		groups = append(groups, g)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("read rollups: %w", err)
	}
	_ = rows.Close()
	// Performance findings are read by when they were detected: their own
	// time is the offender span's, which is behind the watermark by then.
	perf, err := u.performanceGroups(ctx, project, from, upTo)
	if err != nil {
		return err
	}
	groups = append(groups, perf...)

	ids := map[identity]uuid.UUID{}
	exceptions := map[identity]uuid.UUID{}
	for _, g := range groups {
		key := identity{g.app, g.fingerprint, g.version}
		id, ok := ids[key]
		if !ok {
			if id, err = u.issueFor(ctx, tx, project, g, from, upTo); err != nil {
				return err
			}
			ids[key] = id
		}
		if id == uuid.Nil {
			continue // a client error nobody marked as server-caused
		}
		if err := u.recordReleases(ctx, tx, project, id, g, upTo); err != nil {
			return err
		}
		// A resolved Issue seen again after the minute it was resolved in is a
		// Regression: unresolved again, flagged, with the minute it came back.
		if _, err := tx.Exec(ctx, `
			UPDATE issues SET status = 'unresolved', regressed = true, regressed_at = $2,
				resolved_at = NULL, resolved_by = NULL, resolved_by_system = false, updated_at = now()
			WHERE id = $1 AND status = 'resolved' AND $2 > date_trunc('minute', resolved_at)`,
			id, g.lastSeen.UTC()); err != nil {
			return err
		}
		if err := addOccurrences(ctx, tx, id, g.environment, g.occurrences, g.firstSeen, g.lastSeen); err != nil {
			return err
		}
		if g.source == SourceException {
			exceptions[key] = id
		}
	}
	for key, id := range exceptions {
		if err := u.keepRepresentativeStack(ctx, tx, project, key, id, from, upTo); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO issue_upkeep_state (project_id, synced_through) VALUES ($1, $2)
		ON CONFLICT (project_id) DO UPDATE SET synced_through = EXCLUDED.synced_through`, project, upTo); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// recordReleases stamps the Issue with the Release of its first occurrence
// when g holds it, and, when g brings back a resolved Issue, with the Release
// of the first occurrence after it was resolved. Both are NULL when the app
// reports no Release.
func (u *Upkeep) recordReleases(ctx context.Context, tx pgx.Tx, project, id uuid.UUID, g group, upTo time.Time) error {
	var firstSeen time.Time
	var unstamped bool
	var status string
	var resolvedAt *time.Time
	if err := tx.QueryRow(ctx, `SELECT first_seen, first_seen_release IS NULL, status, resolved_at FROM issues WHERE id = $1`, id).
		Scan(&firstSeen, &unstamped, &status, &resolvedAt); err != nil {
		return err
	}
	if g.firstSeen.Before(firstSeen) || (g.firstSeen.Equal(firstSeen) && unstamped) {
		release, err := u.releaseSince(ctx, project, g, g.firstSeen, upTo)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE issues SET first_seen_release = $2 WHERE id = $1`, id, release); err != nil {
			return err
		}
	}
	if status == "resolved" && resolvedAt != nil && g.lastSeen.After(resolvedAt.UTC().Truncate(time.Minute)) {
		release, err := u.releaseSince(ctx, project, g, resolvedAt.UTC().Truncate(time.Minute).Add(time.Minute), upTo)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE issues SET regressed_in_release = $2 WHERE id = $1`, id, release); err != nil {
			return err
		}
	}
	return nil
}

// releaseSince is the Release of the earliest raw occurrence of g's
// Fingerprint in its environment in [since, upTo): nil when it reports none or
// the raw row has aged out.
func (u *Upkeep) releaseSince(ctx context.Context, project uuid.UUID, g group, since, upTo time.Time) (*string, error) {
	if g.source == SourcePerformance {
		return nil, nil // performance findings carry no Release
	}
	table := "api_logs"
	if g.source == SourceResponse {
		table = "api_requests"
	}
	var release string
	err := u.ch.QueryRow(ctx, `
		SELECT release FROM `+table+`
		WHERE project_id = ? AND app_id = ? AND environment = ? AND fingerprint = ? AND fingerprint_version = ? AND timestamp >= ? AND timestamp < ?
		ORDER BY timestamp ASC LIMIT 1`, project, g.app, g.environment, g.fingerprint, g.version, since, upTo).Scan(&release)
	if errors.Is(err, sql.ErrNoRows) || release == "" {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("issues: release of first occurrence: %w", err)
	}
	return &release, nil
}

// keepRepresentativeStack stores the frames of the Issue's latest occurrence
// in [from, upTo) and the commit it ran on the Issue, so its stack outlives the raw logs. An Issue
// whose occurrences carry no frames keeps the stack it has. The frames are
// stored source-mapped with the maps uploaded by then; the raw log keeps them
// as they arrived.
func (u *Upkeep) keepRepresentativeStack(ctx context.Context, q dbtx, project uuid.UUID, key identity, id uuid.UUID, from, upTo time.Time) error {
	var frames, commit string
	err := u.ch.QueryRow(ctx, `
		SELECT frames, commit FROM api_logs
		WHERE project_id = ? AND app_id = ? AND fingerprint = ? AND fingerprint_version = ? AND frames != '' AND timestamp >= ? AND timestamp < ?
		ORDER BY timestamp DESC LIMIT 1`, project, key.app, key.fingerprint, key.version, from, upTo).Scan(&frames, &commit)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return fmt.Errorf("read representative stack: %w", err)
	}
	var stack stacktrace.Stack
	var culprit string
	if json.Unmarshal([]byte(frames), &stack) == nil {
		sourcemaps.Apply(ctx, sourcemaps.NewStore(u.ch), project, &stack)
		frames = stack.JSON()
		culprit = mappedCulprit(&stack)
	}
	_, err = q.Exec(ctx, `UPDATE issues SET stack_frames = $2::jsonb, stack_commit = $3, culprit = COALESCE(NULLIF($4, ''), culprit) WHERE id = $1`,
		id, frames, commit, culprit)
	return err
}

// mappedCulprit is the culprit of a source-mapped stack: its top in-app frame
// as "file:function", the way the Fingerprint names it; empty when that frame
// was not mapped, so the culprit taken from the raw stack stands.
func mappedCulprit(stack *stacktrace.Stack) string {
	top := stack.TopInApp()
	if top == nil || !top.SourceMapped {
		return ""
	}
	return fingerprint.Normalize(top.File + ":" + top.Function)
}

// addOccurrences counts occurrences of an Issue in an environment between
// first and last, and widens the Issue's own first and last seen to them.
func addOccurrences(ctx context.Context, q dbtx, id uuid.UUID, environment string, occurrences uint64, first, last time.Time) error {
	if _, err := q.Exec(ctx, `
		UPDATE issues SET first_seen = LEAST(first_seen, $2), last_seen = GREATEST(last_seen, $3), updated_at = now() WHERE id = $1`,
		id, first.UTC(), last.UTC()); err != nil {
		return err
	}
	_, err := q.Exec(ctx, `
		INSERT INTO issue_environment_counts (issue_id, environment, occurrences, first_seen, last_seen)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (issue_id, environment) DO UPDATE SET
			occurrences = issue_environment_counts.occurrences + EXCLUDED.occurrences,
			first_seen = LEAST(issue_environment_counts.first_seen, EXCLUDED.first_seen),
			last_seen = GREATEST(issue_environment_counts.last_seen, EXCLUDED.last_seen)`,
		id, environment, int64(occurrences), first.UTC(), last.UTC())
	return err
}

// autoResolve resolves, as the system, the project's unresolved Issues with no
// occurrence for AutoResolveAfter. Ignored Issues stay ignored.
func (u *Upkeep) autoResolve(ctx context.Context, project uuid.UUID) error {
	now := u.opts.Now().UTC()
	_, err := u.pool.Exec(ctx, `
		UPDATE issues SET status = 'resolved', resolved_at = $2, resolved_by = NULL, resolved_by_system = true,
			regressed = false, regressed_at = NULL, regressed_in_release = NULL, updated_at = now()
		WHERE project_id = $1 AND status = 'unresolved' AND last_seen < $3`, project, now, now.Add(-AutoResolveAfter))
	if err != nil {
		return fmt.Errorf("auto-resolve: %w", err)
	}
	return nil
}

// issueFor returns the Issue of g, creating it from a sample occurrence when
// it is new. A client error response that reads like no server fault has no
// Issue: uuid.Nil.
func (u *Upkeep) issueFor(ctx context.Context, tx pgx.Tx, project uuid.UUID, g group, from, upTo time.Time) (uuid.UUID, error) {
	var id uuid.UUID
	err := tx.QueryRow(ctx, `SELECT id FROM issues WHERE project_id = $1 AND app_id = $2 AND fingerprint_version = $3 AND fingerprint = $4`,
		project, g.app, int16(g.version), g.fingerprint).Scan(&id)
	if err == nil {
		return id, nil
	}
	if err != pgx.ErrNoRows {
		return uuid.Nil, err
	}
	if g.source == SourceResponse {
		return u.responseIssueFor(ctx, tx, project, g, from, upTo)
	}
	if g.source == SourcePerformance {
		return u.performanceIssueFor(ctx, tx, project, g)
	}
	var message, payload, excType string
	if err := u.ch.QueryRow(ctx, `
		SELECT message, payload, attributes['exception.type'] FROM api_logs
		WHERE project_id = ? AND app_id = ? AND fingerprint = ? AND fingerprint_version = ? AND timestamp >= ? AND timestamp < ?
		ORDER BY timestamp DESC LIMIT 1`, project, g.app, g.fingerprint, g.version, from, upTo).Scan(&message, &payload, &excType); err != nil {
		// The raw row aged out before the Issue was created: the Fingerprint is all that is left.
		message, payload, excType = "Exception "+g.fingerprint, "", ""
	}
	culprit := fingerprint.Frame(payload)
	if culprit == "" {
		culprit = fingerprint.Normalize(message)
	}
	err = tx.QueryRow(ctx, `
		INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, title, culprit, first_seen, last_seen)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		ON CONFLICT (project_id, app_id, fingerprint_version, fingerprint) DO UPDATE SET updated_at = now()
		RETURNING id`,
		project, g.app, g.fingerprint, int16(g.version), SourceException, title(message, excType), culprit,
		g.firstSeen.UTC(), g.lastSeen.UTC()).Scan(&id)
	return id, err
}

// title is the first line of an exception message, "<type>: <message>", capped.
func title(message, excType string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(message), "\n")
	if excType != "" && !strings.HasPrefix(line, excType) {
		line = excType + ": " + line
	}
	if r := []rune(line); len(r) > maxTitleChars {
		line = string(r[:maxTitleChars])
	}
	return line
}

// unstamped selects the exception rows written before Fingerprints existed.
const unstamped = "fingerprint_version = 0 AND logger_name = 'apilens.exception' AND level IN ('ERROR', 'CRITICAL')"

// Backfill stamps the Fingerprint of the exception rows still within
// retention that were stored before Fingerprints existed, one day partition at
// a time, and seeds the error rollups for them (materialized views fire only
// on insert). The SQL is the read-time grouping, so existing groups keep their
// identity. It is idempotent: stamped rows are skipped.
func (u *Upkeep) Backfill(ctx context.Context) error {
	rows, err := u.ch.Query(ctx, `SELECT DISTINCT toDate(timestamp) FROM api_logs WHERE `+unstamped+` ORDER BY 1`)
	if err != nil {
		return fmt.Errorf("issues: backfill days: %w", err)
	}
	var days []time.Time
	for rows.Next() {
		var d time.Time
		if err := rows.Scan(&d); err != nil {
			_ = rows.Close()
			return fmt.Errorf("issues: backfill days: %w", err)
		}
		days = append(days, d)
	}
	_ = rows.Close()
	for _, d := range days {
		if err := u.backfillDay(ctx, d); err != nil {
			return fmt.Errorf("issues: backfill %s: %w", d.Format(time.DateOnly), err)
		}
	}
	return u.backfillResponses(ctx)
}

// unstampedResponses selects the error responses written before their
// Fingerprints were stamped at ingest.
const unstampedResponses = "fingerprint_version = 0 AND status_code >= 400"

// backfillResponses is Backfill for the error responses of api_requests.
func (u *Upkeep) backfillResponses(ctx context.Context) error {
	rows, err := u.ch.Query(ctx, `SELECT DISTINCT toDate(timestamp) FROM api_requests WHERE `+unstampedResponses+` ORDER BY 1`)
	if err != nil {
		return fmt.Errorf("issues: backfill response days: %w", err)
	}
	var days []time.Time
	for rows.Next() {
		var d time.Time
		if err := rows.Scan(&d); err != nil {
			_ = rows.Close()
			return fmt.Errorf("issues: backfill response days: %w", err)
		}
		days = append(days, d)
	}
	_ = rows.Close()
	for _, d := range days {
		where := "toDate(timestamp) = ? AND " + unstampedResponses
		for _, r := range []struct{ table, bucket string }{{"api_errors_1m", "toStartOfMinute"}, {"api_errors_1h", "toStartOfHour"}} {
			err := u.ch.Exec(ctx, "INSERT INTO "+r.table+` SELECT project_id, app_id, environment, `+r.bucket+`(timestamp) AS bucket, 'response',
				`+fingerprint.ResponseStampSQL+` AS fp, `+fmt.Sprint(fingerprint.Version)+`, path, method, status_code,
				count(), uniqState(consumer_id)
				FROM api_requests WHERE `+where+`
				GROUP BY project_id, app_id, environment, bucket, fp, path, method, status_code`, d)
			if err != nil {
				return fmt.Errorf("issues: backfill responses %s: %w", d.Format(time.DateOnly), err)
			}
		}
		err := u.ch.Exec(ctx, `ALTER TABLE api_requests UPDATE fingerprint = `+fingerprint.ResponseStampSQL+`, fingerprint_version = `+fmt.Sprint(fingerprint.Version)+
			` WHERE `+where+` SETTINGS mutations_sync = 2`, d)
		if err != nil {
			return fmt.Errorf("issues: backfill responses %s: %w", d.Format(time.DateOnly), err)
		}
	}
	return nil
}

func (u *Upkeep) backfillDay(ctx context.Context, day time.Time) error {
	where := "toDate(timestamp) = ? AND " + unstamped
	for _, r := range []struct{ table, bucket string }{{"api_errors_1m", "toStartOfMinute"}, {"api_errors_1h", "toStartOfHour"}} {
		err := u.ch.Exec(ctx, "INSERT INTO "+r.table+` SELECT project_id, app_id, environment, `+r.bucket+`(timestamp) AS bucket, 'exception',
			`+fingerprint.StampSQL+` AS fp, `+fmt.Sprint(fingerprint.Version)+`, endpoint_path, endpoint_method, status_code,
			count(), uniqState(consumer_id)
			FROM api_logs WHERE `+where+`
			GROUP BY project_id, app_id, environment, bucket, fp, endpoint_path, endpoint_method, status_code`, day)
		if err != nil {
			return err
		}
	}
	return u.ch.Exec(ctx, `ALTER TABLE api_logs UPDATE fingerprint = `+fingerprint.StampSQL+`, fingerprint_version = `+fmt.Sprint(fingerprint.Version)+
		` WHERE `+where+` SETTINGS mutations_sync = 2`, day)
}

// Args is the periodic job that keeps Issues fresh.
type Args struct{}

// Kind is the job kind.
func (Args) Kind() string { return "issues.upkeep" }

// Worker works Args.
type Worker struct {
	river.WorkerDefaults[Args]
	upkeep *Upkeep
}

// NewWorker returns the upkeep worker.
func NewWorker(u *Upkeep) *Worker { return &Worker{upkeep: u} }

// Work runs one upkeep.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error { return w.upkeep.Run(ctx) }

// responseIssueFor creates the Issue of an error response group from a sample
// response. Every 5xx group becomes an Issue; a 4xx group only when its message
// reads like a server fault, and then as suggested server-caused.
func (u *Upkeep) responseIssueFor(ctx context.Context, tx pgx.Tx, project uuid.UUID, g group, from, upTo time.Time) (uuid.UUID, error) {
	var body, method, path string
	if err := u.ch.QueryRow(ctx, `
		SELECT response_payload, method, path FROM api_requests
		WHERE project_id = ? AND app_id = ? AND fingerprint = ? AND fingerprint_version = ? AND timestamp >= ? AND timestamp < ?
		ORDER BY timestamp DESC LIMIT 1`, project, g.app, g.fingerprint, g.version, from, upTo).Scan(&body, &method, &path); err != nil {
		body, method, path = "", "", "" // the raw row aged out: the status is all that is left
	}
	message := fingerprint.ResponseLabel(body)
	serverCaused := ""
	if g.status < 500 {
		if !fingerprint.ServerCaused(message) {
			return uuid.Nil, nil
		}
		serverCaused = ServerCausedSuggested
	}
	return insertResponseIssue(ctx, tx, project, g.app, g.fingerprint, int16(g.version), g.status, message, method, path, serverCaused, g.firstSeen, g.lastSeen)
}

// dbtx is the part of a pool or transaction the Issue writes use.
type dbtx interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// responseTitle is the status and the normalised message of an error response.
func responseTitle(status uint16, message string) string {
	t := strings.TrimSpace(fmt.Sprintf("%d %s", status, fingerprint.NormalizeMessage(message)))
	if r := []rune(t); len(r) > maxTitleChars {
		t = string(r[:maxTitleChars])
	}
	return t
}

func insertResponseIssue(ctx context.Context, q dbtx, project, app uuid.UUID, fp string, version int16, status uint16, message, method, path, serverCaused string, first, last time.Time) (uuid.UUID, error) {
	var id uuid.UUID
	err := q.QueryRow(ctx, `
		INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, status_code, title, example, culprit, server_caused, first_seen, last_seen)
		VALUES ($1, $2, $3, $4, 'response', $5, $6, $7, $8, NULLIF($9::text, ''), $10, $11)
		ON CONFLICT (project_id, app_id, fingerprint_version, fingerprint) DO UPDATE SET updated_at = now()
		RETURNING id`,
		project, app, fp, version, int32(status), responseTitle(status, message), message, strings.TrimSpace(method+" "+path), serverCaused,
		first.UTC(), last.UTC()).Scan(&id)
	return id, err
}
