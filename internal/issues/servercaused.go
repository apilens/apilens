package issues

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/fingerprint"
)

// What decides whether a 4xx response Issue counts as a server failure.
const (
	// ServerCausedSuggested: the message matched the built-in keywords. It
	// counts until a person rejects it.
	ServerCausedSuggested = "suggested"
	// Confirmed and Rejected are a person's choice; it sticks for the Fingerprint.
	Confirmed = "confirmed"
	Rejected  = "rejected"
)

var (
	// ErrUnknownFingerprint: no Issue and no stored response has the Fingerprint.
	ErrUnknownFingerprint = errors.New("issues: unknown response fingerprint")
	// ErrNotClientError: only a 4xx response Fingerprint can be server-caused.
	ErrNotClientError = errors.New("issues: fingerprint is not a client error response")
)

// MarkServerCaused records a person's choice (Confirmed or Rejected) for the
// 4xx response Fingerprint of an app and returns its Issue, creating the Issue
// from a stored response when the Fingerprint had none. Rejecting ignores the
// Issue so the choice is remembered; confirming un-ignores it.
//
// A created Issue takes in the Fingerprint's earlier occurrences that upkeep
// skipped while it had no Issue, as far back as the rollups reach.
func MarkServerCaused(ctx context.Context, pg dbtx, conn driver.Conn, project, app uuid.UUID, fp, state string, user uuid.UUID, now time.Time) (uuid.UUID, error) {
	if state != Confirmed && state != Rejected {
		return uuid.Nil, fmt.Errorf("issues: server-caused state %q is neither %s nor %s", state, Confirmed, Rejected)
	}
	pool, ok := pg.(interface {
		Begin(context.Context) (pgx.Tx, error)
	})
	if !ok {
		return uuid.Nil, errors.New("issues: server-caused needs a pool or a transaction")
	}
	var id uuid.UUID
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		// The upkeep lock keeps the backfill and the next upkeep from counting the same minute.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('issues.upkeep:' || $1::text, 0))`, project); err != nil {
			return err
		}
		var err error
		id, err = markServerCaused(ctx, tx, conn, project, app, fp, state, user, now)
		return err
	})
	if err != nil {
		return uuid.Nil, err
	}
	return id, nil
}

func markServerCaused(ctx context.Context, pg dbtx, conn driver.Conn, project, app uuid.UUID, fp, state string, user uuid.UUID, now time.Time) (uuid.UUID, error) {
	var id uuid.UUID
	var source string
	var status *int32
	err := pg.QueryRow(ctx, `SELECT id, source, status_code FROM issues WHERE project_id = $1 AND app_id = $2 AND fingerprint_version = $3 AND fingerprint = $4`,
		project, app, int16(fingerprint.Version), fp).Scan(&id, &source, &status)
	switch {
	case err == nil:
		if source != SourceResponse || status == nil || *status >= 500 {
			return uuid.Nil, ErrNotClientError
		}
	case errors.Is(err, pgx.ErrNoRows):
		var code uint16
		var body, method, path string
		var at time.Time
		err := conn.QueryRow(ctx, `
			SELECT status_code, response_payload, method, path, timestamp FROM api_requests
			WHERE project_id = ? AND app_id = ? AND fingerprint = ? AND fingerprint_version = ?
			ORDER BY timestamp DESC LIMIT 1`, project, app, fp, uint8(fingerprint.Version)).Scan(&code, &body, &method, &path, &at)
		if errors.Is(err, sql.ErrNoRows) {
			return uuid.Nil, ErrUnknownFingerprint
		}
		if err != nil {
			return uuid.Nil, fmt.Errorf("issues: sample response: %w", err)
		}
		if code >= 500 {
			return uuid.Nil, ErrNotClientError
		}
		if id, err = insertResponseIssue(ctx, pg, project, app, fp, int16(fingerprint.Version), code, fingerprint.ResponseMessage(body), method, path, "", at, at); err != nil {
			return uuid.Nil, fmt.Errorf("issues: create issue: %w", err)
		}
		if err := backfillOccurrences(ctx, pg, conn, project, app, fp, id); err != nil {
			return uuid.Nil, err
		}
	default:
		return uuid.Nil, err
	}
	_, err = pg.Exec(ctx, `
		UPDATE issues SET server_caused = $2,
			status = CASE WHEN $2 = 'rejected' THEN 'ignored' WHEN status = 'ignored' THEN 'unresolved' ELSE status END,
			ignored_at = CASE WHEN $2 = 'rejected' THEN $3::timestamptz END,
			ignored_by = CASE WHEN $2 = 'rejected' THEN $4::uuid END,
			resolved_at = CASE WHEN $2 = 'rejected' THEN NULL ELSE resolved_at END,
			resolved_by = CASE WHEN $2 = 'rejected' THEN NULL ELSE resolved_by END,
			resolved_by_system = CASE WHEN $2 = 'rejected' THEN false ELSE resolved_by_system END,
			regressed = false, regressed_at = NULL, regressed_in_release = NULL, updated_at = now()
		WHERE id = $1 AND server_caused IS DISTINCT FROM $2`, id, state, now.UTC(), user)
	if err != nil {
		return uuid.Nil, fmt.Errorf("issues: set server-caused: %w", err)
	}
	return id, nil
}

// backfillOccurrences counts the occurrences of a response Fingerprint that
// upkeep has already passed (before its synced-through minute), which it
// skipped because the Fingerprint had no Issue. Upkeep counts the rest.
func backfillOccurrences(ctx context.Context, pg dbtx, conn driver.Conn, project, app uuid.UUID, fp string, id uuid.UUID) error {
	var through time.Time
	err := pg.QueryRow(ctx, `SELECT synced_through FROM issue_upkeep_state WHERE project_id = $1`, project).Scan(&through)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // upkeep has not run: it will count everything
	}
	if err != nil {
		return fmt.Errorf("issues: upkeep state: %w", err)
	}
	rows, err := conn.Query(ctx, `
		SELECT environment, sum(occurrences), min(bucket), max(bucket) FROM api_errors_1m
		WHERE project_id = ? AND app_id = ? AND source = 'response' AND fingerprint = ? AND fingerprint_version = ? AND bucket < ?
		GROUP BY environment`, project, app, fp, uint8(fingerprint.Version), through)
	if err != nil {
		return fmt.Errorf("issues: read history: %w", err)
	}
	type history struct {
		environment         string
		occurrences         uint64
		firstSeen, lastSeen time.Time
	}
	var found []history
	for rows.Next() {
		var h history
		if err := rows.Scan(&h.environment, &h.occurrences, &h.firstSeen, &h.lastSeen); err != nil {
			_ = rows.Close()
			return fmt.Errorf("issues: read history: %w", err)
		}
		found = append(found, h)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("issues: read history: %w", err)
	}
	_ = rows.Close()
	for _, h := range found {
		if err := addOccurrences(ctx, pg, id, h.environment, h.occurrences, h.firstSeen, h.lastSeen); err != nil {
			return fmt.Errorf("issues: backfill: %w", err)
		}
	}
	return nil
}
