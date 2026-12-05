//go:build integration

package ingest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIngestHealthInValkey: the minutes the edge writes make a project
// degraded for HealthWindow minutes after trouble, and healthy again once the
// trouble is older than that.
func TestIngestHealthInValkey(t *testing.T) {
	ctx := context.Background()
	client, err := cache.Connect(ctx, testutil.Valkey(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	stats := NewValkeyStats(client)
	project, other := uuid.New(), uuid.New()
	now := time.Now().UTC().Truncate(time.Minute)

	degraded := func(p uuid.UUID, at time.Time) bool {
		t.Helper()
		got, err := stats.Degraded(ctx, p, at)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if degraded(project, now) {
		t.Fatal("a project with no counters is degraded")
	}
	for i := 0; i < 3; i++ {
		if err := stats.AddHealth(ctx, now, project, MinuteHealth{Accepted: 500}); err != nil {
			t.Fatal(err)
		}
	}
	if degraded(project, now) {
		t.Fatal("healthy traffic reads as degraded")
	}
	if err := stats.AddHealth(ctx, now, project, MinuteHealth{Rejected: 4, Backpressure: 4}); err != nil {
		t.Fatal(err)
	}
	if !degraded(project, now) {
		t.Fatal("backpressure did not degrade the project")
	}
	if degraded(other, now) {
		t.Fatal("another project is degraded by this project's trouble")
	}
	if !degraded(project, now.Add((HealthWindow-1)*time.Minute)) {
		t.Fatalf("trouble forgotten before %d minutes", HealthWindow)
	}
	if degraded(project, now.Add(HealthWindow*time.Minute)) {
		t.Fatalf("still degraded %d minutes after the trouble", HealthWindow)
	}
}
