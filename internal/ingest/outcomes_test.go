package ingest

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

type fakeOutcomeSink struct {
	mu   sync.Mutex
	rows []pipeline.OutcomeRow
	err  error
}

func (s *fakeOutcomeSink) SubmitOutcomes(_ context.Context, rows []pipeline.OutcomeRow) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	s.rows = append(s.rows, rows...)
	return nil
}

func (s *fakeOutcomeSink) sum(app uuid.UUID, category, outcome, reason string) (quantity, bytes uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.rows {
		if r.AppID == app && r.Category == category && r.Outcome == outcome && r.Reason == reason {
			quantity += r.Quantity
			bytes += r.Bytes
		}
	}
	return quantity, bytes
}

func TestOutcomeOf(t *testing.T) {
	for reason, want := range map[string]string{
		ReasonRecordsPerMinute:      OutcomeRateLimited,
		ReasonBytesPerDay:           OutcomeRateLimited,
		ReasonKeyRecordsPerMinute:   OutcomeRateLimited,
		inboundfilters.ReasonBot:    OutcomeFiltered,
		ReasonInvalid:               OutcomeInvalid,
		ReasonStorageUnavailable:    OutcomeStorageUnavailable,
		"app_limit":                 OutcomeRejected,
		ReasonEnvironmentNotAllowed: OutcomeRejected,
	} {
		if got := outcomeOf(reason); got != want {
			t.Errorf("outcomeOf(%q) = %q, want %q", reason, got, want)
		}
	}
	if categoryOf("otlp_spans") != "spans" || categoryOf(signalRum) != "rum_events" || categoryOf("requests") != "requests" {
		t.Error("categoryOf does not fold OTLP and RUM signals")
	}
}

func TestOutcomesSumAndFlush(t *testing.T) {
	sink := &fakeOutcomeSink{}
	o := NewOutcomes(sink, slog.New(slog.NewTextHandler(io.Discard, nil)))
	o.now = func() time.Time { return fixedNow }

	for range 2 {
		tl := newTally("requests", testProject)
		tl.charge(testProject, 100)
		tl.accept(testApp, "production")
		tl.accept(testApp, "production")
		tl.reject(testApp, inboundfilters.ReasonBot, 1)
		tl.limit(testApp, "spike")
		o.record("requests", tl)
	}
	o.flush(context.Background())

	if q, _ := sink.sum(testApp, "requests", OutcomeAccepted, ""); q != 4 {
		t.Errorf("accepted = %d, want 4", q)
	}
	if q, _ := sink.sum(testApp, "requests", OutcomeFiltered, inboundfilters.ReasonBot); q != 2 {
		t.Errorf("filtered = %d, want 2", q)
	}
	if q, _ := sink.sum(testApp, "requests", OutcomeLimited, "spike"); q != 2 {
		t.Errorf("limited = %d, want 2", q)
	}
	if _, b := sink.sum(uuid.Nil, "requests", OutcomeAccepted, ""); b != 200 {
		t.Errorf("project bytes = %d, want 200", b)
	}
	for _, r := range sink.rows {
		if r.ProjectID != testProject || !r.Bucket.Equal(fixedNow.UTC().Truncate(time.Minute)) {
			t.Fatalf("row %+v: want the project and the minute", r)
		}
	}
	// Summed in memory: one row per key, not one per call.
	if len(sink.rows) != 4 {
		t.Errorf("rows = %d, want 4", len(sink.rows))
	}
}

func TestOutcomesKeptWhenTheWriteFails(t *testing.T) {
	sink := &fakeOutcomeSink{err: errors.New("closed")}
	o := NewOutcomes(sink, slog.New(slog.NewTextHandler(io.Discard, nil)))
	o.now = func() time.Time { return fixedNow }
	tl := newTally("logs", testProject)
	tl.accept(testApp, "production")
	o.record("logs", tl)
	o.flush(context.Background())

	sink.err = nil
	tl = newTally("logs", testProject)
	tl.accept(testApp, "production")
	o.record("logs", tl)
	o.flush(context.Background())
	if q, _ := sink.sum(testApp, "logs", OutcomeAccepted, ""); q != 2 {
		t.Fatalf("accepted = %d, want 2 (the failed write carried over)", q)
	}
}

func TestEdgeRecordsOutcomesWithoutValkey(t *testing.T) {
	out := &fakeOutcomeSink{}
	o := NewOutcomes(out, slog.New(slog.NewTextHandler(io.Discard, nil)))
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, &fakeSink{}, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithOutcomes(o)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	if rec := post(t, mux, "/v1/requests", validRequest, nil); rec.Code != http.StatusOK {
		t.Fatalf("code = %d %s", rec.Code, rec.Body)
	}
	o.flush(context.Background())
	if q, _ := out.sum(testApp, "requests", OutcomeAccepted, ""); q != 1 {
		t.Fatalf("accepted outcomes = %d, want 1", q)
	}
}
