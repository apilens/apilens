//go:build integration

package ingest

import (
	"context"
	"maps"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/testutil"
)

// TestDroppedLogLinesInValkey: dropped lines are kept per app, day and level
// next to the rejection reasons, and a day without drops reads as none.
func TestDroppedLogLinesInValkey(t *testing.T) {
	ctx := context.Background()
	client, err := cache.Connect(ctx, testutil.Valkey(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	stats := NewValkeyStats(client)
	app := uuid.New()
	day := time.Date(2026, 10, 22, 12, 0, 0, 0, time.UTC)

	for range 2 {
		deltas := map[uuid.UUID]Breakdown{app: {DroppedBy: map[string]int64{"INFO": 3, "DEBUG": 1}, RejectedBy: map[string]int64{ReasonInvalid: 1}}}
		if err := stats.AddUsage(ctx, day, uuid.Nil, ProjectVolume{}, deltas); err != nil {
			t.Fatal(err)
		}
	}
	got, err := stats.AppUsage(ctx, app, []time.Time{day, day.AddDate(0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	if want := map[string]int64{"INFO": 6, "DEBUG": 2}; !maps.Equal(got[0].DroppedBy, want) {
		t.Errorf("dropped = %v, want %v", got[0].DroppedBy, want)
	}
	if got[0].RejectedBy[ReasonInvalid] != 2 {
		t.Errorf("rejected = %v, want invalid 2", got[0].RejectedBy)
	}
	if len(got[1].DroppedBy) != 0 {
		t.Errorf("next day dropped = %v, want none", got[1].DroppedBy)
	}
}
