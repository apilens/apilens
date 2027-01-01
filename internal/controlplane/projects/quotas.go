package projects

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// IngestQuotas are a project's own ingest limits (projects.quota_*), the
// abuse limits the ingest edge answers 429 quota_exceeded past. Each
// replaces the install default (ingest.quota.*) when set; nil uses the
// default, 0 means unlimited for the project.
type IngestQuotas struct {
	RecordsPerMinute *int64
	BytesPerDay      *int64
}

// IngestQuotas returns the project id's own ingest limits (ErrNotFound when
// it is gone).
func (s *Service) IngestQuotas(ctx context.Context, id uuid.UUID) (IngestQuotas, error) {
	row, err := db.New(s.pool).GetProjectIngestQuotas(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return IngestQuotas{}, ErrNotFound
	}
	if err != nil {
		return IngestQuotas{}, fmt.Errorf("projects: get ingest quotas: %w", err)
	}
	return ingestQuotas(row.QuotaRecordsPerMinute, row.QuotaBytesPerDay), nil
}

// SetIngestQuotas replaces the project id's own ingest limits on behalf of
// user and returns them. A negative limit, or a records limit above the
// column's range, is ErrInvalid. A change records project.updated with the
// previous and next limits and, after the commit, drops the project's keys
// from every verifier cache (WithDeletion), since the edge reads the limits
// with the key; without that they apply within the key cache TTL.
func (s *Service) SetIngestQuotas(ctx context.Context, user, id uuid.UUID, q IngestQuotas) (IngestQuotas, error) {
	if (q.RecordsPerMinute != nil && (*q.RecordsPerMinute < 0 || *q.RecordsPerMinute > math.MaxInt32)) ||
		(q.BytesPerDay != nil && *q.BytesPerDay < 0) {
		return IngestQuotas{}, ErrInvalid
	}
	var (
		out    IngestQuotas
		hashes []string
	)
	_, err := s.write(ctx, user, id, func(qs *db.Queries, cur *db.LockActiveProjectRow) (*audit.Event, error) {
		row, err := qs.GetProjectIngestQuotas(ctx, cur.ID)
		if err != nil {
			return nil, fmt.Errorf("projects: get ingest quotas: %w", err)
		}
		prev := ingestQuotas(row.QuotaRecordsPerMinute, row.QuotaBytesPerDay)
		out = q
		changes := audit.Diff(prev.auditValues(), q.auditValues())
		if changes == nil {
			return nil, nil
		}
		var records *int32
		if q.RecordsPerMinute != nil {
			n := int32(*q.RecordsPerMinute) //nolint:gosec // G115: range checked above
			records = &n
		}
		if err := qs.SetProjectIngestQuotas(ctx, db.SetProjectIngestQuotasParams{ID: cur.ID, RecordsPerMinute: records, BytesPerDay: q.BytesPerDay}); err != nil {
			return nil, fmt.Errorf("projects: set ingest quotas: %w", err)
		}
		if s.invalidate != nil {
			if hashes, err = qs.ListProjectKeyHashes(ctx, cur.ID); err != nil {
				return nil, fmt.Errorf("projects: list key hashes: %w", err)
			}
		}
		return &audit.Event{Kind: audit.ProjectUpdated, Target: projectTarget(cur.ID, cur.Name), Changes: changes}, nil
	})
	if err != nil {
		return IngestQuotas{}, err
	}
	// After the commit, so a verifier that reloads a key sees the change. A
	// failed invalidation only delays the change to the key cache TTL.
	for _, h := range hashes {
		if err := s.invalidate(ctx, h); err != nil {
			slog.WarnContext(ctx, "projects: could not invalidate api keys after an ingest quota change", "project_id", id, "error", err)
			break
		}
	}
	return out, nil
}

func ingestQuotas(records *int32, bytes *int64) IngestQuotas {
	var q IngestQuotas
	if records != nil {
		n := int64(*records)
		q.RecordsPerMinute = &n
	}
	q.BytesPerDay = bytes
	return q
}

// auditValues is q as audit diff values; a default limit is null.
func (q IngestQuotas) auditValues() map[string]any {
	v := func(p *int64) any {
		if p == nil {
			return nil
		}
		return *p
	}
	return map[string]any{"quota_records_per_minute": v(q.RecordsPerMinute), "quota_bytes_per_day": v(q.BytesPerDay)}
}
