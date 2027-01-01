//go:build integration

package ingest

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/testutil"
)

// TestSpikesInValkey runs spike detection over the counters the edge writes
// to a real Valkey: no history means no spike; with a week of history a
// minute well above the baseline is a spike, and the edge stores that
// minute's successful requests as base records and counts them.
func TestSpikesInValkey(t *testing.T) {
	ctx := context.Background()
	client, err := cache.Connect(ctx, testutil.Valkey(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	stats := NewValkeyStats(client)
	cfg := config.SpikeConfig{Enabled: true, Multiplier: 3, FloorPerMinute: 10}
	now := time.Date(2026, 10, 22, 12, 0, 30, 0, time.UTC)
	today := now.Truncate(24 * time.Hour)

	t.Run("no history, no spike", func(t *testing.T) {
		project := uuid.New()
		if err := stats.AddHealth(ctx, now, project, MinuteHealth{Accepted: 1_000_000}); err != nil {
			t.Fatal(err)
		}
		if spiking, err := NewValkeySpikes(client, cfg).Spiking(ctx, project, now, 1); err != nil || spiking {
			t.Fatalf("Spiking = %v, %v, want false without history", spiking, err)
		}
	})

	t.Run("a week of history", func(t *testing.T) {
		project := uuid.New()
		// 14 400 records a day is 10 a minute: the threshold is 30.
		for i := 1; i <= 7; i++ {
			if err := stats.AddUsage(ctx, today.AddDate(0, 0, -i), project, ProjectDelta{Accepted: 14_400}, nil); err != nil {
				t.Fatal(err)
			}
		}
		spikes := NewValkeySpikes(client, cfg)
		if err := stats.AddHealth(ctx, now, project, MinuteHealth{Accepted: 25}); err != nil {
			t.Fatal(err)
		}
		if spiking, err := spikes.Spiking(ctx, project, now, 5); err != nil || spiking {
			t.Fatalf("30 records: Spiking = %v, %v, want false", spiking, err)
		}
		if spiking, err := spikes.Spiking(ctx, project, now, 6); err != nil || !spiking {
			t.Fatalf("31 records: Spiking = %v, %v, want true", spiking, err)
		}
		// The next minute starts from zero.
		if spiking, err := spikes.Spiking(ctx, project, now.Add(time.Minute), 6); err != nil || spiking {
			t.Fatalf("next minute: Spiking = %v, %v, want false", spiking, err)
		}
	})

	t.Run("over HTTP", func(t *testing.T) {
		// fakeVerifier answers testProject: clear its counters first.
		var keys []string
		for i := 0; i <= 7; i++ {
			keys = append(keys, usageKey(testProject, fixedNow.AddDate(0, 0, -i)))
		}
		keys = append(keys, healthKey(testProject, fixedNow), statsKey(testApp, fixedNow))
		if err := client.Do(ctx, client.B().Del().Key(keys...).Build()).Error(); err != nil {
			t.Fatal(err)
		}
		for i := 1; i <= 7; i++ {
			if err := stats.AddUsage(ctx, fixedNow.AddDate(0, 0, -i), testProject, ProjectDelta{Accepted: 1440}, nil); err != nil {
				t.Fatal(err)
			}
		}
		// Baseline 1 a minute, threshold max(10, 3) = 10; 9 already accepted.
		if err := stats.AddHealth(ctx, fixedNow, testProject, MinuteHealth{Accepted: 9}); err != nil {
			t.Fatal(err)
		}
		sink := &fakeSink{}
		cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
		e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry()).
			WithStats(stats).WithSpikes(NewValkeySpikes(client, config.SpikeConfig{Enabled: true, Multiplier: 3, FloorPerMinute: 10}))
		e.now = func() time.Time { return fixedNow }
		mux := http.NewServeMux()
		e.Register(mux)

		rec := post(t, mux, "/v1/requests", spikeBatch, nil)
		if rec.Code != http.StatusOK || rec.Header().Get(HeaderCapture) != "limited" || rec.Header().Get(HeaderCaptureReason) != ReasonSpike {
			t.Fatalf("got %d, headers %v", rec.Code, rec.Header())
		}
		if len(sink.requests) != 2 || sink.requests[0].ResponsePayload != "" || sink.requests[1].ResponsePayload != "boom" {
			t.Fatalf("requests = %+v", sink.requests)
		}
		usage, err := stats.AppUsage(ctx, testApp, []time.Time{fixedNow})
		if err != nil {
			t.Fatal(err)
		}
		if got := usage[0].LimitedBy[ReasonSpike]; got != 1 || usage[0].Accepted != 2 {
			t.Fatalf("app usage = %+v, want 2 accepted, 1 limited:spike", usage[0])
		}
		n, err := client.Do(ctx, client.B().Hget().Key(usageKey(testProject, fixedNow)).Field(usageAccepted).Build()).AsInt64()
		if err != nil || n != 2 {
			t.Fatalf("project accepted today = %d, %v, want 2", n, err)
		}
	})
}
