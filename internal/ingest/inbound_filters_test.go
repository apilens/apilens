package ingest

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	promtest "github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
	"github.com/apilens/apilens/internal/platform/config"
)

type fakeFilters struct {
	f   inboundfilters.Filters
	err error
}

func (s fakeFilters) Matcher(_ context.Context, projectID uuid.UUID) (*inboundfilters.Matcher, error) {
	if s.err != nil {
		return nil, s.err
	}
	if projectID != testProject {
		return nil, errors.New("unexpected project")
	}
	return inboundfilters.Compile(s.f)
}

func newFilterEdge(t *testing.T, src FilterSource, stats StatsStore, q Quota) (*Edge, *fakeSink, http.Handler) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	sink := &fakeSink{}
	e := New(fakeVerifier{}, twoApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry()).
		WithStats(stats).WithQuota(q)
	if src != nil {
		e.WithInboundFilters(src)
	}
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, sink, mux
}

// filterBatch is one record of each kind the filters drop and two kept ones.
func filterBatch(t *testing.T) string {
	t.Helper()
	ts := "2026-10-22T11:59:00Z"
	rec := func(app, path, ua, ip string) map[string]any {
		return map[string]any{"app_id": app, "timestamp": ts, "method": "GET", "path": path, "raw_path": path, "status_code": 200, "user_agent": ua, "ip_address": ip}
	}
	browser := "Mozilla/5.0 Safari/605.1.15"
	return jsonBody(t, "requests",
		rec("storefront", "/healthz", "kube-probe/1.29", "10.1.0.4"),
		rec("storefront", "/orders", "Mozilla/5.0 (compatible; Googlebot/2.1)", "66.249.66.1"),
		rec("billing", "/orders", browser, "127.0.0.1"),
		rec("billing", "/internal/jobs", browser, "198.51.100.1"),
		rec("billing", "/orders", browser, "203.0.113.9"),
		rec("storefront", "/orders", browser, "198.51.100.1"),
		rec("billing", "/health/db", "HeadlessChrome/120", "198.51.100.2"),
	)
}

func TestEdgeDropsFilteredRequests(t *testing.T) {
	stats := &memUsage{}
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	e, sink, h := newFilterEdge(t, fakeFilters{f: inboundfilters.Filters{
		HealthChecks: true, Bots: true, Localhost: true, Paths: []string{"/internal/*"}, IPs: []string{"203.0.113.0/24"},
	}}, stats, q)
	rec := post(t, h, "/v1/requests", filterBatch(t), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	if len(sink.requests) != 2 || sink.requests[0].Path != "/orders" || sink.requests[1].Path != "/health/db" {
		t.Fatalf("stored = %+v", sink.requests)
	}
	// Filtered records are not charged to the quota.
	if len(q.calls) != 1 || q.calls[0].records != 2 {
		t.Errorf("quota calls = %+v, want one call of 2 records", q.calls)
	}
	// Counted per app as rejected, by reason.
	want := map[uuid.UUID]map[string]int64{
		testApp:    {inboundfilters.ReasonHealthCheck: 1, inboundfilters.ReasonBot: 1},
		billingApp: {inboundfilters.ReasonLocalhost: 1, inboundfilters.ReasonPath: 1, inboundfilters.ReasonIP: 1},
	}
	for app, reasons := range want {
		for r, n := range reasons {
			if got := stats.reasons[app][r]; got != n {
				t.Errorf("app %s %s = %d, want %d", app, r, got, n)
			}
		}
		if got := stats.byApp[app]; got.Rejected != int64(len(reasons)) || got.Accepted != 1 {
			t.Errorf("app %s counts = %+v", app, got)
		}
	}
	for _, r := range inboundfilters.Reasons {
		if got := promtest.ToFloat64(e.filtered.WithLabelValues(r)); got != 1 {
			t.Errorf("apilens_ingest_filtered_total{reason=%q} = %v, want 1", r, got)
		}
	}
	if got := promtest.ToFloat64(e.records.WithLabelValues("requests", "filtered")); got != 5 {
		t.Errorf("records filtered = %v, want 5", got)
	}
	// Filters are noise, never ingest trouble.
	tl := tally{testApp: &appTally{Breakdown: Breakdown{RejectedBy: map[string]int64{inboundfilters.ReasonBot: 50}}}}
	if h := tl.health(); h.Rejected != 0 {
		t.Errorf("health counts filtered records: %+v", h)
	}
}

func TestEdgeFiltersAllOrNothing(t *testing.T) {
	// Every record filtered: 200 with nothing accepted, nothing charged.
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	_, sink, h := newFilterEdge(t, fakeFilters{f: inboundfilters.Defaults()}, &memUsage{}, q)
	body := jsonBody(t, "requests", map[string]any{"app_id": "storefront", "timestamp": "2026-10-22T11:59:00Z", "method": "GET", "path": "/ping", "status_code": 200})
	if rec := post(t, h, "/v1/requests", body, nil); rec.Code != http.StatusOK || len(sink.requests) != 0 || len(q.calls) != 0 {
		t.Fatalf("all filtered: %d %s, stored %d, quota calls %d", rec.Code, rec.Body, len(sink.requests), len(q.calls))
	}

	// No filter source, or one that is down: nothing is filtered (fail open).
	for name, src := range map[string]FilterSource{"no source": nil, "source down": fakeFilters{err: errors.New("postgres down")}} {
		_, sink, h := newFilterEdge(t, src, &memUsage{}, &fakeQuota{decision: QuotaDecision{Allowed: true}})
		if rec := post(t, h, "/v1/requests", filterBatch(t), nil); rec.Code != http.StatusOK || len(sink.requests) != 7 {
			t.Errorf("%s: %d, stored %d, want 7", name, rec.Code, len(sink.requests))
		}
	}
}
