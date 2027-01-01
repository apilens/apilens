package ingest

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/gzip"
	promtest "github.com/prometheus/client_golang/prometheus/testutil"
	"google.golang.org/genproto/googleapis/rpc/status"
	"google.golang.org/protobuf/proto"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/platform/config"
)

type quotaCall struct {
	project        uuid.UUID
	records, bytes int64
}

type fakeQuota struct {
	mu       sync.Mutex
	calls    []quotaCall
	charges  []Charge
	decision QuotaDecision
	err      error
}

func (q *fakeQuota) Admit(_ context.Context, c Charge) (QuotaDecision, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.calls = append(q.calls, quotaCall{c.ProjectID, c.Records, c.Bytes})
	q.charges = append(q.charges, c)
	return q.decision, q.err
}

func newQuotaEdge(t *testing.T, q Quota, sink *fakeSink) (*Edge, http.Handler) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithQuota(q)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, mux
}

func TestQuotaChargesRecordsAndDecompressedBytes(t *testing.T) {
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	sink := &fakeSink{}
	_, h := newQuotaEdge(t, q, sink)

	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write([]byte(validRequest))
	_ = zw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/requests", &gz)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Content-Encoding", "gzip")
	req.Header.Set("X-API-Key", testKey)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || len(sink.requests) != 1 {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	want := quotaCall{testProject, 1, int64(len(validRequest))}
	if len(q.calls) != 1 || q.calls[0] != want {
		t.Fatalf("quota calls = %+v, want [%+v]", q.calls, want)
	}
}

func TestQuotaExceededIs429WithRetryAfter(t *testing.T) {
	q := &fakeQuota{decision: QuotaDecision{Reason: ReasonRecordsPerMinute, RetryAfter: 1500 * time.Millisecond}}
	sink := &fakeSink{}
	e, h := newQuotaEdge(t, q, sink)

	rec := post(t, h, "/v1/requests", validRequest, nil)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Retry-After"); got != "2" {
		t.Errorf("Retry-After = %q, want 2 (rounded up)", got)
	}
	if len(sink.requests) != 0 {
		t.Errorf("rejected batch was stored: %+v", sink.requests)
	}
	if got := promtest.ToFloat64(e.rejected.WithLabelValues(ReasonRecordsPerMinute)); got != 1 {
		t.Errorf("apilens_ingest_rejected_total{reason=records_per_minute} = %v, want 1", got)
	}

	// Every record signal is limited, and a sub-second wait still says 1.
	q.decision = QuotaDecision{Reason: ReasonBytesPerDay, RetryAfter: time.Millisecond}
	for path, body := range map[string]string{
		"/v1/logs":    `{"logs":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","level":"INFO","message":"hi"}]}`,
		"/v1/traces":  `{"spans":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","name":"x"}]}`,
		"/v1/deploys": `{"deploys":[{"release":"v1"}]}`,
	} {
		rec := post(t, h, path, body, nil)
		if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "1" {
			t.Errorf("%s: got %d Retry-After=%q %s", path, rec.Code, rec.Header().Get("Retry-After"), rec.Body)
		}
	}
	if got := promtest.ToFloat64(e.rejected.WithLabelValues(ReasonBytesPerDay)); got != 3 {
		t.Errorf("apilens_ingest_rejected_total{reason=bytes_per_day} = %v, want 3", got)
	}
}

func TestQuotaOTLPIsResourceExhausted(t *testing.T) {
	q := &fakeQuota{decision: QuotaDecision{Reason: ReasonRecordsPerMinute, RetryAfter: 30 * time.Second}}
	sink := &fakeSink{}
	_, h := newQuotaEdge(t, q, sink)
	span := &tracepb.Span{TraceId: traceID, SpanId: spanID, Name: "GET /", StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 1}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
		{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span, span}}}},
	}}
	rec := otlpPost(t, h, "/otlp/v1/traces", req)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "30" {
		t.Fatalf("got %d Retry-After=%q", rec.Code, rec.Header().Get("Retry-After"))
	}
	var st status.Status
	if err := proto.Unmarshal(rec.Body.Bytes(), &st); err != nil || st.GetCode() != 8 {
		t.Fatalf("status = %+v (%v), want RESOURCE_EXHAUSTED", &st, err)
	}
	if len(q.calls) != 1 || q.calls[0].records != 2 || q.calls[0].bytes <= 0 {
		t.Errorf("quota calls = %+v, want 2 spans and the body size", q.calls)
	}
	if len(sink.spans) != 0 {
		t.Errorf("rejected export was stored")
	}
}

func TestQuotaFailsOpen(t *testing.T) {
	q := &fakeQuota{err: errors.New("valkey down")}
	sink := &fakeSink{}
	_, h := newQuotaEdge(t, q, sink)
	if rec := post(t, h, "/v1/requests", validRequest, nil); rec.Code != http.StatusOK || len(sink.requests) != 1 {
		t.Fatalf("got %d %s, want the batch admitted while the quota backend is down", rec.Code, rec.Body)
	}
}

func TestQuotaNotChargedForRejectedAuth(t *testing.T) {
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	_, h := newQuotaEdge(t, q, &fakeSink{})
	if rec := post(t, h, "/v1/requests", validRequest, map[string]string{"X-API-Key": "nope"}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("got %d", rec.Code)
	}
	if rec := post(t, h, "/v1/requests", `{"requests":[]}`, nil); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("got %d", rec.Code)
	}
	if len(q.calls) != 0 {
		t.Fatalf("quota charged for refused requests: %+v", q.calls)
	}
}

func TestValkeyQuotaWithoutLimitsAdmits(t *testing.T) {
	d, err := NewValkeyQuota(nil, config.QuotaConfig{}).Admit(context.Background(), Charge{ProjectID: testProject, Records: 1, Bytes: 1})
	if err != nil || !d.Allowed {
		t.Fatalf("Admit = %+v, %v", d, err)
	}
}

// limitedVerifier answers testKey as a key with a per-key rate limit.
type limitedVerifier struct{ perMinute int }

func (v limitedVerifier) Verify(ctx context.Context, raw string) (apikeys.Principal, error) {
	p, err := fakeVerifier{}.Verify(ctx, raw)
	p.RateLimitPerMinute = v.perMinute
	return p, err
}

func newLimitedKeyEdge(t *testing.T, q Quota, perMinute int, sink *fakeSink) (*Edge, http.Handler) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(limitedVerifier{perMinute}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithQuota(q)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, mux
}

func TestQuotaChargesTheKeyRateLimit(t *testing.T) {
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	_, h := newLimitedKeyEdge(t, q, 120, &fakeSink{})
	if rec := post(t, h, "/v1/requests", validRequest, nil); rec.Code != http.StatusOK {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	want := Charge{ProjectID: testProject, KeyID: testKeyID, KeyRecordsPerMinute: 120, Records: 1, Bytes: int64(len(validRequest))}
	if len(q.charges) != 1 || q.charges[0] != want {
		t.Fatalf("charges = %+v, want [%+v]", q.charges, want)
	}
}

func TestKeyRateLimitIs429LikeTheProjectQuota(t *testing.T) {
	q := &fakeQuota{decision: QuotaDecision{Reason: ReasonKeyRecordsPerMinute, RetryAfter: 2500 * time.Millisecond}}
	sink := &fakeSink{}
	e, h := newLimitedKeyEdge(t, q, 10, sink)
	rec := post(t, h, "/v1/requests", validRequest, nil)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "3" {
		t.Fatalf("got %d Retry-After=%q %s", rec.Code, rec.Header().Get("Retry-After"), rec.Body)
	}
	if body := rec.Body.String(); !strings.Contains(body, `"error":"quota_exceeded"`) || !strings.Contains(body, "API key rate limit exceeded (key_records_per_minute)") {
		t.Fatalf("body = %s", body)
	}
	if len(sink.requests) != 0 {
		t.Fatalf("rejected batch was stored: %+v", sink.requests)
	}
	if got := promtest.ToFloat64(e.rejected.WithLabelValues(ReasonKeyRecordsPerMinute)); got != 1 {
		t.Fatalf("apilens_ingest_rejected_total{reason=key_records_per_minute} = %v, want 1", got)
	}
}

func ptr64(n int64) *int64 { return &n }

// TestChargeBucketsResolveProjectLimits: a project's own limit replaces the
// default, 0 turns that limit off for the project, nil keeps the default.
func TestChargeBucketsResolveProjectLimits(t *testing.T) {
	defaults := config.QuotaConfig{RecordsPerMinute: 6000, BytesPerDay: 1 << 30}
	type limit struct {
		reason   string
		capacity int64
	}
	for _, c := range []struct {
		name   string
		charge Charge
		want   []limit
	}{
		{"defaults", Charge{}, []limit{{ReasonRecordsPerMinute, 6000}, {ReasonBytesPerDay, 1 << 30}}},
		{"own records limit", Charge{ProjectRecordsPerMinute: ptr64(50000)}, []limit{{ReasonRecordsPerMinute, 50000}, {ReasonBytesPerDay, 1 << 30}}},
		{"unlimited bytes", Charge{ProjectBytesPerDay: ptr64(0)}, []limit{{ReasonRecordsPerMinute, 6000}}},
		{"both unlimited, key limit stays", Charge{ProjectRecordsPerMinute: ptr64(0), ProjectBytesPerDay: ptr64(0), KeyRecordsPerMinute: 10}, []limit{{ReasonKeyRecordsPerMinute, 10}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var got []limit
			for _, b := range chargeBuckets(defaults, c.charge) {
				got = append(got, limit{b.reason, b.capacity})
			}
			if !slices.Equal(got, c.want) {
				t.Fatalf("buckets = %v, want %v", got, c.want)
			}
		})
	}
	// A project may set a limit the install does not have.
	if got := chargeBuckets(config.QuotaConfig{}, Charge{ProjectRecordsPerMinute: ptr64(100)}); len(got) != 1 || got[0].capacity != 100 {
		t.Fatalf("buckets without defaults = %+v", got)
	}
}

// quotaVerifier answers testKey as a key of a project with its own quotas.
type quotaVerifier struct{ records, bytes *int64 }

func (v quotaVerifier) Verify(ctx context.Context, raw string) (apikeys.Principal, error) {
	p, err := fakeVerifier{}.Verify(ctx, raw)
	p.QuotaRecordsPerMinute, p.QuotaBytesPerDay = v.records, v.bytes
	return p, err
}

func TestQuotaChargesTheProjectsOwnLimits(t *testing.T) {
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	records, perDay := ptr64(0), ptr64(5<<30)
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(quotaVerifier{records, perDay}, fakeApps{}, &fakeSink{}, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithQuota(q)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	if rec := post(t, mux, "/v1/requests", validRequest, nil); rec.Code != http.StatusOK {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	if len(q.charges) != 1 || q.charges[0].ProjectRecordsPerMinute != records || q.charges[0].ProjectBytesPerDay != perDay {
		t.Fatalf("charges = %+v, want the project's limits", q.charges)
	}
}
