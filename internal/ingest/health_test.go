package ingest

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

func TestDegraded(t *testing.T) {
	for _, tc := range []struct {
		name    string
		minutes []MinuteHealth
		want    bool
	}{
		{"nothing seen", nil, false},
		{"healthy", []MinuteHealth{{Accepted: 500}, {Accepted: 480}}, false},
		{"backpressure in any minute", []MinuteHealth{{Accepted: 500}, {Accepted: 400, Rejected: 1, Backpressure: 1}}, true},
		{"a few refusals in a busy minute", []MinuteHealth{{Accepted: 500, Rejected: 20}}, false},
		{"more than a fifth refused", []MinuteHealth{{Accepted: 100, Rejected: 40}}, true},
		{"a share at the limit is not over it", []MinuteHealth{{Accepted: 80, Rejected: 20}}, false},
		{"too few refusals to judge", []MinuteHealth{{Accepted: 0, Rejected: 9}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := Degraded(tc.minutes); got != tc.want {
				t.Errorf("Degraded(%+v) = %v, want %v", tc.minutes, got, tc.want)
			}
		})
	}
}

// healthStats is a StatsStore that also keeps the project health.
type healthStats struct {
	memStats
	hmu     sync.Mutex
	minutes map[uuid.UUID]MinuteHealth
	at      time.Time
}

func (s *healthStats) AddHealth(_ context.Context, minute time.Time, project uuid.UUID, h MinuteHealth) error {
	s.hmu.Lock()
	defer s.hmu.Unlock()
	if s.minutes == nil {
		s.minutes = map[uuid.UUID]MinuteHealth{}
	}
	cur := s.minutes[project]
	s.minutes[project] = MinuteHealth{cur.Accepted + h.Accepted, cur.Rejected + h.Rejected, cur.Backpressure + h.Backpressure}
	s.at = minute
	return nil
}

// TestProjectHealthCounters: stored records count as accepted, quota refusals
// as rejected, records the overloaded sink could not take as rejected and
// backpressure; invalid records count in neither.
func TestProjectHealthCounters(t *testing.T) {
	stats := &healthStats{}
	e, h := newStatsEdge(t, stats, nil)
	sink := &fakeSink{}
	e.sink = sink
	req := func(app string) map[string]any {
		return map[string]any{"app_id": app, "timestamp": "2026-10-22T11:59:00Z", "method": "GET", "path": "/", "status_code": 200}
	}
	if rec := post(t, h, "/v1/requests", jsonBody(t, "requests", req("storefront"), req("billing")), nil); rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body)
	}
	if got := stats.minutes[testProject]; got != (MinuteHealth{Accepted: 2}) {
		t.Fatalf("after a good batch: %+v", got)
	}

	invalid := map[string]any{"app_id": "storefront", "method": "GET", "path": "/", "status_code": 200}
	post(t, h, "/v1/requests", jsonBody(t, "requests", invalid, req("storefront")), nil)
	if got := stats.minutes[testProject]; got != (MinuteHealth{Accepted: 3}) {
		t.Fatalf("an invalid record must not count as ingest trouble: %+v", got)
	}

	sink.err = pipeline.ErrOverloaded
	if rec := post(t, h, "/v1/requests", jsonBody(t, "requests", req("storefront"), req("billing")), nil); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("overloaded: code = %d: %s", rec.Code, rec.Body)
	}
	if got := stats.minutes[testProject]; got != (MinuteHealth{Accepted: 3, Rejected: 2, Backpressure: 2}) {
		t.Fatalf("after overload: %+v", got)
	}
	if !stats.at.Equal(fixedNow) {
		t.Errorf("minute = %v, want %v", stats.at, fixedNow)
	}
}

func TestProjectHealthQuotaRefusal(t *testing.T) {
	stats := &healthStats{}
	q := &fakeQuota{decision: QuotaDecision{Reason: ReasonRecordsPerMinute, RetryAfter: time.Second}}
	_, h := newStatsEdge(t, stats, q)
	rec := map[string]any{"app_id": "storefront", "timestamp": "2026-10-22T11:59:00Z", "method": "GET", "path": "/", "status_code": 200}
	if r := post(t, h, "/v1/requests", jsonBody(t, "requests", rec, rec), nil); r.Code != http.StatusTooManyRequests {
		t.Fatalf("code = %d", r.Code)
	}
	if got := stats.minutes[testProject]; got != (MinuteHealth{Rejected: 2}) {
		t.Fatalf("quota refusal: %+v", got)
	}
}
