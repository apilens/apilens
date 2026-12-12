package sourcemaps

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
)

// Store keeps source maps in ClickHouse by project and Debug ID. The column is
// ZSTD-compressed and the table follows the logs retention. A project can only
// reach its own rows: every statement filters on the project.
type Store struct{ conn driver.Conn }

// NewStore returns a Store over conn.
func NewStore(conn driver.Conn) *Store { return &Store{conn: conn} }

// Put stores raw as the source map of the project's Debug ID, replacing an
// earlier upload of the same Debug ID.
func (s *Store) Put(ctx context.Context, project uuid.UUID, debugID string, raw []byte, at time.Time) error {
	return s.conn.Exec(ctx, `INSERT INTO api_source_maps (project_id, debug_id, timestamp, source_map) VALUES (?, ?, ?, ?)`,
		project, debugID, at.UTC(), string(raw))
}

// Load returns the project's source map for the Debug ID, nil when there is none.
func (s *Store) Load(ctx context.Context, project uuid.UUID, debugID string) ([]byte, error) {
	var raw string
	err := s.conn.QueryRow(ctx, `SELECT source_map FROM api_source_maps WHERE project_id = ? AND debug_id = ?
		ORDER BY timestamp DESC LIMIT 1`, project, debugID).Scan(&raw)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("load source map: %w", err)
	}
	return []byte(raw), nil
}

// Info is what is known of a stored map without reading it.
type Info struct {
	DebugID    string
	Size       int
	UploadedAt time.Time
}

// Stat describes the project's source map for the Debug ID; nil when there is none.
func (s *Store) Stat(ctx context.Context, project uuid.UUID, debugID string) (*Info, error) {
	var size uint64
	var at time.Time
	err := s.conn.QueryRow(ctx, `SELECT length(source_map), timestamp FROM api_source_maps WHERE project_id = ? AND debug_id = ?
		ORDER BY timestamp DESC LIMIT 1`, project, debugID).Scan(&size, &at)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("stat source map: %w", err)
	}
	return &Info{DebugID: debugID, Size: int(size), UploadedAt: at.UTC()}, nil
}
