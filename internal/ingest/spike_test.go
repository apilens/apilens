package ingest

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	promtest "github.com/prometheus/client_golang/prometheus/testutil"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

func TestSpikeBaseline(t *testing.T) {
	const day = 24 * 60
	all := []bool{true, true, true, true, true, true, true}
	for _, c := range []struct {
		name     string
		accepted []int64
		present  []bool
		want     float64
		ok       bool
	}{
		{"no history", make([]int64, 7), make([]bool, 7), 0, false},
		{"a full week", []int64{day, day, day, 2 * day, day, day, day}, all, 8.0 / 7, true},
		// The first day seen may be partial: it is left out, and the quiet
		// days after it count as zero.
		{"three days", []int64{0, 0, 0, 0, 50, 2 * day, 0}, []bool{false, false, false, false, true, true, false}, 1, true},
		{"only yesterday, possibly partial", []int64{0, 0, 0, 0, 0, 0, 10 * day}, []bool{false, false, false, false, false, false, true}, 0, false},
		{"history since the oldest day counts whole", []int64{7 * day, 0, 0, 0, 0, 0, 0}, []bool{true, false, false, false, false, false, false}, 1, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, ok := spikeBaseline(c.accepted, c.present)
			if ok != c.ok || math.Abs(got-c.want) > 1e-9 {
				t.Fatalf("spikeBaseline = %v, %v, want %v, %v", got, ok, c.want, c.ok)
			}
		})
	}
}

func TestSpikeThreshold(t *testing.T) {
	cfg := config.SpikeConfig{Enabled: true, Multiplier: 3, FloorPerMinute: 1000}
	for _, c := range []struct {
		baseline float64
		want     int64
	}{
		{0, 1000},      // the floor
		{300, 1000},    // 900 < floor
		{400.2, 1201},  // 3 × baseline, rounded up
		{10000, 30000}, // a busy project
	} {
		if got := spikeThreshold(cfg, c.baseline); got != c.want {
			t.Errorf("spikeThreshold(%v) = %d, want %d", c.baseline, got, c.want)
		}
	}
}

func TestStripDetail(t *testing.T) {
	row := pipeline.RequestRow{
		StatusCode: 200, ResponseTimeMs: 12, RequestSize: 10, ResponseSize: 20, ConsumerID: "c1",
		RequestPayload: `{"a":1}`, ResponsePayload: `{"ok":true}`, RequestHeaders: `{"x":"1"}`, ResponseHeaders: `{"y":"2"}`,
		Sampled: true, Deps: []pipeline.Dependency{{Kind: "db", Calls: 2}},
	}
	stripDetail(&row)
	if row.RequestPayload != "" || row.ResponsePayload != "" || row.RequestHeaders != "" || row.ResponseHeaders != "" || row.Sampled {
		t.Fatalf("detail kept: %+v", row)
	}
	if row.StatusCode != http.StatusOK || row.ResponseTimeMs != 12 || row.RequestSize != 10 || row.ResponseSize != 20 || row.ConsumerID != "c1" || len(row.Deps) != 1 {
		t.Fatalf("metrics lost: %+v", row)
	}
}

// fakeSpikes answers a fixed verdict and records the calls.
type fakeSpikes struct {
	spiking bool
	err     error
	calls   []int
}

func (f *fakeSpikes) Spiking(_ context.Context, projectID uuid.UUID, _ time.Time, incoming int) (bool, error) {
	if projectID != testProject {
		return false, errors.New("unexpected project")
	}
	f.calls = append(f.calls, incoming)
	return f.spiking, f.err
}

func newSpikeEdge(t *testing.T, d SpikeDetector, sink *fakeSink, stats StatsStore) (*Edge, http.Handler) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry()).WithSpikes(d)
	if stats != nil {
		e.WithStats(stats)
	}
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, mux
}

const spikeBatch = `{"requests":[
 {"timestamp":"2026-10-22T11:59:00Z","method":"GET","path":"/ok","status_code":200,"request_payload":"{\"q\":1}","response_payload":"{\"ok\":true}","request_headers":"{\"a\":\"b\"}","response_headers":"{\"c\":\"d\"}"},
 {"timestamp":"2026-10-22T11:59:00Z","method":"POST","path":"/fail","status_code":500,"request_payload":"{\"q\":2}","response_payload":"boom","request_headers":"{\"a\":\"b\"}"}
]}`

func TestSpikeLimitsSuccessfulRequests(t *testing.T) {
	sink := &fakeSink{}
	stats := &memUsage{}
	spikes := &fakeSpikes{spiking: true}
	e, h := newSpikeEdge(t, spikes, sink, stats)
	rec := post(t, h, "/v1/requests", spikeBatch, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("got %d %s, want 200: a spike never refuses", rec.Code, rec.Body)
	}
	if rec.Header().Get(HeaderCapture) != "limited" || rec.Header().Get(HeaderCaptureReason) != ReasonSpike {
		t.Fatalf("headers = %v", rec.Header())
	}
	if len(spikes.calls) != 1 || spikes.calls[0] != 2 {
		t.Fatalf("detector calls = %v, want [2]", spikes.calls)
	}
	if len(sink.requests) != 2 {
		t.Fatalf("stored %d requests, want 2", len(sink.requests))
	}
	ok, fail := sink.requests[0], sink.requests[1]
	if ok.RequestPayload != "" || ok.ResponsePayload != "" || ok.RequestHeaders != "" || ok.ResponseHeaders != "" || ok.Sampled {
		t.Errorf("successful request kept its detail: %+v", ok)
	}
	if fail.RequestPayload == "" || fail.ResponsePayload != "boom" || fail.RequestHeaders == "" || !fail.Sampled {
		t.Errorf("error lost its detail: %+v", fail)
	}
	if got := promtest.ToFloat64(e.limited.WithLabelValues(ReasonSpike)); got != 1 {
		t.Errorf("apilens_ingest_capture_limited_total{reason=spike} = %v, want 1", got)
	}
	if got := stats.limited[testApp][ReasonSpike]; got != 1 {
		t.Errorf("limited:spike = %d, want 1", got)
	}
	if got := stats.accepted[testProject]; got != 2 {
		t.Errorf("project accepted = %d, want 2 (limited records are accepted)", got)
	}
}

func TestNoSpikeKeepsDetail(t *testing.T) {
	for name, d := range map[string]*fakeSpikes{
		"calm":                 {},
		"detector unavailable": {spiking: true, err: errors.New("valkey down")},
	} {
		t.Run(name, func(t *testing.T) {
			sink := &fakeSink{}
			_, h := newSpikeEdge(t, d, sink, nil)
			rec := post(t, h, "/v1/requests", spikeBatch, nil)
			if rec.Code != http.StatusOK || rec.Header().Get(HeaderCapture) != "" {
				t.Fatalf("got %d, %s = %q", rec.Code, HeaderCapture, rec.Header().Get(HeaderCapture))
			}
			if len(sink.requests) != 2 || sink.requests[0].ResponsePayload == "" || !sink.requests[0].Sampled {
				t.Fatalf("requests = %+v", sink.requests)
			}
		})
	}
}

func TestSpikeLimitsOTLPRequestsOnly(t *testing.T) {
	sink := &fakeSink{}
	_, h := newSpikeEdge(t, &fakeSpikes{spiking: true}, sink, nil)
	server := &tracepb.Span{TraceId: traceID, SpanId: spanID, Name: "POST /x", Kind: tracepb.Span_SPAN_KIND_SERVER,
		StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 1_000_000, Attributes: []*commonpb.KeyValue{
			str("http.request.method", "POST"), str("http.route", "/x"), num("http.response.status_code", 201),
			str("apilens.request.body", `{"a":1}`), str("apilens.response.body", `{"ok":true}`)}}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
		{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{server}}}},
	}}
	rec := otlpPost(t, h, "/otlp/v1/traces", req)
	if rec.Code != http.StatusOK || rec.Header().Get(HeaderCapture) != "limited" {
		t.Fatalf("got %d, headers %v", rec.Code, rec.Header())
	}
	if len(sink.requests) != 1 || sink.requests[0].RequestPayload != "" || sink.requests[0].ResponsePayload != "" || sink.requests[0].Sampled {
		t.Fatalf("request = %+v, want a base record", sink.requests)
	}
	if len(sink.spans) != 1 || len(sink.spans[0].Attributes) == 0 {
		t.Fatalf("span = %+v, want it stored in full", sink.spans)
	}
}
