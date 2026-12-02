//go:build integration

package purge_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/purge"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// Turning storing off deletes the content the projects already have (both
// tables, one mutation per table for all of them), and nothing of another
// project's.
func TestContentPurge(t *testing.T) {
	ctx := context.Background()
	cfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, cfg, testutil.Logger(t)); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	mine, also, other := uuid.New(), uuid.New(), uuid.New()
	now := time.Now().UTC()
	row := func(p uuid.UUID) pipeline.LlmContentRow {
		return pipeline.LlmContentRow{ProjectID: p, Timestamp: now, Attempt: 1, Roles: []string{"user"}, Hashes: []string{"h1"},
			Blobs: []pipeline.LlmContentBlob{{Hash: "h1", Message: `{"role":"user","text":"hi"}`, At: now}}}
	}
	if err := pipeline.ClickHouseInserters(conn).LlmContent(ctx, []pipeline.LlmContentRow{row(mine), row(also), row(other)}); err != nil {
		t.Fatal(err)
	}
	job := &river.Job[purge.ContentArgs]{Args: purge.ContentArgs{ProjectIDs: []uuid.UUID{mine, also}}}
	if err := purge.NewContentWorker(conn).Work(ctx, job); err != nil {
		t.Fatal(err)
	}
	// Content an edge was still writing lands after the first purge (its key was cached, its
	// write queued); the read path hides it (the switch is off), and the second, delayed purge
	// deletes it.
	if err := pipeline.ClickHouseInserters(conn).LlmContent(ctx, []pipeline.LlmContentRow{row(mine)}); err != nil {
		t.Fatal(err)
	}
	if err := purge.NewContentWorker(conn).Work(ctx, job); err != nil {
		t.Fatal(err)
	}
	if d := purge.ContentRepurgeDelay(time.Minute, time.Second); d < time.Minute+30*time.Second+time.Second {
		t.Errorf("second purge after %v: sooner than the key cache TTL, the write timeout and the flush", d)
	}
	for _, table := range purge.LlmContentTables {
		for p, want := range map[uuid.UUID]uint64{mine: 0, also: 0, other: 1} {
			var n uint64
			if err := conn.QueryRow(ctx, "SELECT count() FROM "+table+" WHERE project_id = ?", p).Scan(&n); err != nil {
				t.Fatal(err)
			}
			if n != want {
				t.Errorf("%s: project %s has %d rows, want %d", table, p, n, want)
			}
		}
	}
}

// The delayed purge spares a project whose storing is back on: content
// captured after re-enabling survives it. A project still off, or gone, is
// purged.
func TestDelayedContentPurgeSparesReenabledProjects(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	cfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, cfg, testutil.Logger(t)); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	on, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "back-on", AppSlug: "a", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	off, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "still-off", AppSlug: "b", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE projects SET store_llm_content = false WHERE id = $1`, off.ProjectID); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	row := func(p uuid.UUID) pipeline.LlmContentRow {
		return pipeline.LlmContentRow{ProjectID: p, Timestamp: now, Attempt: 1, Roles: []string{"user"}, Hashes: []string{"h1"},
			Blobs: []pipeline.LlmContentBlob{{Hash: "h1", Message: `{"role":"user","text":"hi"}`, At: now}}}
	}
	if err := pipeline.ClickHouseInserters(conn).LlmContent(ctx, []pipeline.LlmContentRow{row(on.ProjectID), row(off.ProjectID)}); err != nil {
		t.Fatal(err)
	}
	w := purge.NewContentWorker(conn).WithSwitches(db.New(pool))
	job := &river.Job[purge.ContentArgs]{Args: purge.ContentArgs{ProjectIDs: []uuid.UUID{on.ProjectID, off.ProjectID}, Delayed: true}}
	if err := w.Work(ctx, job); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[uuid.UUID]uint64{on.ProjectID: 1, off.ProjectID: 0} {
		var n uint64
		if err := conn.QueryRow(ctx, "SELECT count() FROM api_llm_content WHERE project_id = ?", p).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != want {
			t.Errorf("project %s: %d content rows after the delayed purge, want %d", p, n, want)
		}
	}
}
