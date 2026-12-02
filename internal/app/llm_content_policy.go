package app

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// llmContentPolicy is the edge's view of a project's LLM content switches
// (ingest.LlmContentPolicySource): stored only when the project and its
// organization both allow it; a project that is gone stores nothing.
type llmContentPolicy struct{ q *db.Queries }

func (p llmContentPolicy) LlmContentPolicy(ctx context.Context, project uuid.UUID) (bool, int64, error) {
	row, err := p.q.GetLlmContentPolicy(ctx, project)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, 0, nil
	}
	if err != nil {
		return false, 0, err
	}
	return row.ProjectStore && row.OrgStore, row.LlmContentEpoch, nil
}
