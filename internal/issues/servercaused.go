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
func MarkServerCaused(ctx context.Context, pg dbtx, conn driver.Conn, project, app uuid.UUID, fp, state string, user uuid.UUID, now time.Time) (uuid.UUID, error) {
	if state != Confirmed && state != Rejected {
		return uuid.Nil, fmt.Errorf("issues: server-caused state %q is neither %s nor %s", state, Confirmed, Rejected)
	}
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
			regressed = false, regressed_at = NULL, updated_at = now()
		WHERE id = $1 AND server_caused IS DISTINCT FROM $2`, id, state, now.UTC(), user)
	if err != nil {
		return uuid.Nil, fmt.Errorf("issues: set server-caused: %w", err)
	}
	return id, nil
}
