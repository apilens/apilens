package extlinks

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// ErrNotFound is returned when the target has no such link.
var ErrNotFound = errors.New("extlinks: link not found")

// MaxTitle is the longest link title.
const MaxTitle = 200

// Link is one stored link. The remote and sync fields are empty in v1.
type Link struct {
	ID                uuid.UUID
	Provider          string
	ExternalID        string
	URL               string
	Title             string
	RemoteState       *string
	RemoteStateReason *string
	SyncState         *string
	LastSyncedAt      *time.Time
	CreatedAt         time.Time
}

// Target is the Incident or Issue a link hangs on.
type Target struct {
	column string
	ID     uuid.UUID
}

// IncidentTarget is an Incident.
func IncidentTarget(id uuid.UUID) Target { return Target{"incident_id", id} }

// IssueTarget is an Issue.
func IssueTarget(id uuid.UUID) Target { return Target{"issue_id", id} }

const columns = "id, provider, external_id, url, title, remote_state, remote_state_reason, sync_state, last_synced_at, created_at"

func scan(row pgx.Row) (Link, error) {
	var l Link
	err := row.Scan(&l.ID, &l.Provider, &l.ExternalID, &l.URL, &l.Title, &l.RemoteState, &l.RemoteStateReason, &l.SyncState, &l.LastSyncedAt, &l.CreatedAt)
	l.CreatedAt = l.CreatedAt.UTC()
	return l, err
}

// Add stores a link on the target. Run it in the transaction that records
// the Timeline entry.
func Add(ctx context.Context, d db.DBTX, project uuid.UUID, to Target, by *uuid.UUID, p Parsed, title string) (Link, error) {
	l, err := scan(d.QueryRow(ctx, `INSERT INTO external_links (project_id, `+to.column+`, provider, external_id, url, title, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+columns, project, to.ID, p.Provider, p.ExternalID, p.URL, title, by))
	if err != nil {
		return Link{}, fmt.Errorf("extlinks: add: %w", err)
	}
	return l, nil
}

// List is the target's links, oldest first.
func List(ctx context.Context, d db.DBTX, of Target) ([]Link, error) {
	rows, err := d.Query(ctx, `SELECT `+columns+` FROM external_links WHERE `+of.column+` = $1 ORDER BY created_at, id`, of.ID)
	if err != nil {
		return nil, fmt.Errorf("extlinks: list: %w", err)
	}
	defer rows.Close()
	out := []Link{}
	for rows.Next() {
		l, err := scan(rows)
		if err != nil {
			return nil, fmt.Errorf("extlinks: list: %w", err)
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// Remove deletes a link of the target and returns it; ErrNotFound when the
// target has no such link.
func Remove(ctx context.Context, d db.DBTX, from Target, id uuid.UUID) (Link, error) {
	l, err := scan(d.QueryRow(ctx, `DELETE FROM external_links WHERE id = $1 AND `+from.column+` = $2 RETURNING `+columns, id, from.ID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Link{}, ErrNotFound
	}
	if err != nil {
		return Link{}, fmt.Errorf("extlinks: remove: %w", err)
	}
	return l, nil
}
