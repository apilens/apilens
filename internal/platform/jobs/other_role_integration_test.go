//go:build integration

package jobs_test

import (
	"context"
	"testing"
	"time"

	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/testutil"
)

type elsewhereArgs struct{}

func (elsewhereArgs) Kind() string { return "test.worked_elsewhere" }

// A role that does not work a job kind can still enqueue it, in a
// transaction, for the role that does (the api role's LLM content switch
// enqueues the purge the all-in-one or worker role runs).
func TestInsertTxForAnotherRole(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	reg := jobs.NewRegistry()
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[echoArgs]) error { return nil }))
	c, _ := newClient(t, pool, enabled, reg, 5*time.Second)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	res, err := c.InsertTxElsewhere(ctx, tx, elsewhereArgs{}, nil)
	if err != nil {
		t.Fatalf("insert a kind worked by another role: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	job, err := c.River().JobGet(ctx, res.Job.ID)
	if err != nil || job.Kind != "test.worked_elsewhere" {
		t.Fatalf("job = %+v, %v", job, err)
	}
	// The plain insert refuses it: the reason the content switch failed on the api role.
	if _, err := c.Insert(ctx, elsewhereArgs{}, nil); err == nil {
		t.Fatal("the plain insert accepted an unknown kind; the test no longer shows the api-role failure")
	}
}
