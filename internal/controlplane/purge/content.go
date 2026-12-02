package purge

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// LlmContentTables hold a project's stored LLM call content (plan P8.1).
var LlmContentTables = []string{"api_llm_content", "api_llm_content_blobs"}

// ContentArgs deletes the LLM call content already stored for projects,
// enqueued in the transaction that turns storing it off (a project's switch,
// or its organization's for all of its projects): switched off means none is
// kept, not only that none is added. It is enqueued twice: at once, and again
// once content already in flight at the edges (queued writes, cached keys)
// has landed (ContentRepurgeDelay).
type ContentArgs struct {
	ProjectIDs []uuid.UUID `json:"project_ids"`
	// Delayed marks the second purge: it spares a project whose storing is
	// back on by the time it runs, so content captured after re-enabling
	// survives.
	Delayed bool `json:"delayed,omitempty"`
}

// ContentSwitches reads a project's content switches; db.Queries satisfies it.
type ContentSwitches interface {
	GetLlmContentPolicy(ctx context.Context, id uuid.UUID) (db.GetLlmContentPolicyRow, error)
}

// ContentRepurgeDelay is when the second purge runs after a switch-off: past
// the key cache TTL (an edge may still store content until its key is
// reloaded), the edge's content write timeout and the sink's flush interval,
// with a margin.
func ContentRepurgeDelay(keyCacheTTL, flushInterval time.Duration) time.Duration {
	return keyCacheTTL + contentWriteTimeout + flushInterval + time.Minute
}

// contentWriteTimeout bounds one content write at the edge (ingest's llmContentTimeout).
const contentWriteTimeout = 30 * time.Second

// Kind is the job kind.
func (ContentArgs) Kind() string { return "controlplane.purge_llm_content" }

// ContentWorker works ContentArgs.
type ContentWorker struct {
	river.WorkerDefaults[ContentArgs]
	ch       ClickHouse
	switches ContentSwitches // nil: a delayed purge purges every project it names
}

// WithSwitches lets the delayed purge read whether a project stores content
// again. It returns w.
func (w *ContentWorker) WithSwitches(s ContentSwitches) *ContentWorker {
	w.switches = s
	return w
}

// NewContentWorker returns the worker that deletes a project's LLM content.
func NewContentWorker(ch ClickHouse) *ContentWorker { return &ContentWorker{ch: ch} }

// Timeout leaves room for the ClickHouse mutations.
func (*ContentWorker) Timeout(*river.Job[ContentArgs]) time.Duration { return jobTimeout }

// Work deletes the projects' rows from both content tables, one mutation per
// table for all of them, and waits for the mutations (a retry is harmless:
// the deletes are idempotent).
func (w *ContentWorker) Work(ctx context.Context, job *river.Job[ContentArgs]) error {
	ids := job.Args.ProjectIDs
	if job.Args.Delayed && w.switches != nil {
		ids = nil
		for _, id := range job.Args.ProjectIDs {
			row, err := w.switches.GetLlmContentPolicy(ctx, id)
			switch {
			case errors.Is(err, pgx.ErrNoRows):
				ids = append(ids, id) // gone: purge
			case err != nil:
				return fmt.Errorf("content switch of %s: %w", id, err)
			case !row.ProjectStore || !row.OrgStore:
				ids = append(ids, id) // still off
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	ctx = clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{"mutations_sync": 2}))
	for _, t := range LlmContentTables {
		if err := w.ch.Exec(ctx, "ALTER TABLE "+t+" DELETE WHERE project_id IN ?", ids); err != nil {
			return fmt.Errorf("clickhouse %s: %w", t, err)
		}
	}
	return nil
}
