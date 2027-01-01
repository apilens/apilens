package ingest

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/klauspost/compress/gzip"
	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

// emptyRecords is a batch body of n empty records under field.
func emptyRecords(field string, n int) []byte {
	var b bytes.Buffer
	b.WriteString(`{"` + field + `":[`)
	for i := range n {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString("{}")
	}
	b.WriteString("]}")
	return b.Bytes()
}

func TestDecodeRecords(t *testing.T) {
	tests := []struct {
		name, body string
		want       int
		wantErr    string
	}{
		{"records", `{"requests":[{"a":1},{"b":[1,2]}]}`, 2, ""},
		{"key case ignored", `{"Requests":[{}]}`, 1, ""},
		{"other members skipped", `{"x":{"requests":[{}]},"requests":[{},{}],"y":[1,2,3]}`, 2, ""},
		{"null body", `null`, 0, ""},
		{"null records", `{"requests":null}`, 0, ""},
		{"no records", `{"logs":[{}]}`, 0, ""},
		{"at the cap", string(emptyRecords("requests", 3)), 3, ""},
		{"over the cap", string(emptyRecords("requests", 4)), 0, errTooManyRecords.Error()},
		{"not an object", `[{}]`, 0, "must be an object"},
		{"not an array", `{"requests":{}}`, 0, "must be an array"},
		{"truncated", `{"requests":[{}`, 0, "unexpected end"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			recs, err := decodeRecords([]byte(tt.body), "requests", 3)
			if tt.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("err = %v, want %q", err, tt.wantErr)
				}
				return
			}
			if err != nil || len(recs) != tt.want {
				t.Fatalf("got %d records, %v; want %d", len(recs), err, tt.want)
			}
		})
	}
}

// A body of a million empty records costs what the cap's worth of records
// costs, not a million of them.
func TestDecodeRecordsStopsAtTheCap(t *testing.T) {
	body := emptyRecords("requests", 1_000_000)
	allocs := testing.AllocsPerRun(3, func() {
		if _, err := decodeRecords(body, "requests", 1000); !errors.Is(err, errTooManyRecords) {
			t.Fatalf("err = %v", err)
		}
	})
	if allocs > 5000 {
		t.Fatalf("allocs = %.0f, want about one per record up to the cap", allocs)
	}
}

func TestJSONObjectsOver(t *testing.T) {
	tests := []struct {
		body string
		over bool
	}{
		{`{"a":{"b":{}}}`, false},
		{`{"a":{"b":{},"c":{}}}`, true},
		{`{"a":"{{{{{{"}`, false},
		{`{"a":"\"{{{{{{\\"}`, false},
		{`[{},{},{},{}]`, true},
	}
	for _, tt := range tests {
		if got := jsonObjectsOver([]byte(tt.body), 3); got != tt.over {
			t.Errorf("%s: over = %v, want %v", tt.body, got, tt.over)
		}
	}
}

func TestOTLPWireOver(t *testing.T) {
	spans := func(resources, scopes, perScope int) []byte {
		req := &coltrace.ExportTraceServiceRequest{}
		for range resources {
			rs := &tracepb.ResourceSpans{Resource: resource("storefront")}
			for range scopes {
				ss := &tracepb.ScopeSpans{}
				for range perScope {
					ss.Spans = append(ss.Spans, &tracepb.Span{TraceId: traceID, SpanId: spanID, Name: "x"})
				}
				rs.ScopeSpans = append(rs.ScopeSpans, ss)
			}
			req.ResourceSpans = append(req.ResourceSpans, rs)
		}
		b, _ := proto.Marshal(req)
		return b
	}
	logs := func(n int) []byte {
		sl := &logspb.ScopeLogs{}
		for range n {
			sl.LogRecords = append(sl.LogRecords, &logspb.LogRecord{})
		}
		b, _ := proto.Marshal(&collogs.ExportLogsServiceRequest{ResourceLogs: []*logspb.ResourceLogs{{ScopeLogs: []*logspb.ScopeLogs{sl}}}})
		return b
	}
	tests := []struct {
		name string
		body []byte
		over bool
	}{
		{"spans at the cap", spans(2, 2, 5), false},
		{"spans over", spans(1, 3, 7), true},
		{"groups over", spans(11, 1, 0), true},
		{"scope groups over", spans(1, 20, 0), true},
		{"log records at the cap", logs(20), false},
		{"log records over", logs(21), true},
		{"garbage", []byte{0xff, 0xff, 0xff}, false},
	}
	for _, tt := range tests {
		if got := otlpWireOver(tt.body, 20); got != tt.over {
			t.Errorf("%s: over = %v, want %v", tt.name, got, tt.over)
		}
	}
}

func gzipped(t *testing.T, b []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(b); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// A tiny gzip body that inflates to a flood of empty records or objects is
// refused at every JSON and protobuf entry point.
func TestCompressionExpansionRefused(t *testing.T) {
	sink := &fakeSink{}
	cfg := config.IngestConfig{MaxBodyBytes: 16 << 20, MaxRecordsPerRequest: 1000, MaxJSONObjects: 262_144}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).
		WithMetadata(&fakeMetadata{}).WithHeartbeat(&fakeHeartbeats{}, nil)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	send := func(path, ctype string, body []byte) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(gzipped(t, body)))
		req.Header.Set("Content-Type", ctype)
		req.Header.Set("Content-Encoding", "gzip")
		req.Header.Set("X-API-Key", testKey)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}
	for _, f := range []struct{ path, field string }{{"/v1/requests", "requests"}, {"/v1/logs", "logs"}, {"/v1/traces", "spans"}, {"/v1/deploys", "deploys"}} {
		rec := send(f.path, "application/json", emptyRecords(f.field, 1001))
		if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), "at most 1000 records per request") {
			t.Errorf("%s with 1001 records: %d %s", f.path, rec.Code, rec.Body)
		}
		rec = send(f.path, "application/json", emptyRecords(f.field, 300_000))
		if rec.Code != http.StatusRequestEntityTooLarge || !strings.Contains(rec.Body.String(), "JSON objects") {
			t.Errorf("%s with 300000 objects: %d %s", f.path, rec.Code, rec.Body)
		}
	}
	for _, path := range []string{"/v1/heartbeat", "/v1/metadata", "/otlp/v1/traces"} {
		rec := send(path, "application/json", emptyRecords("junk", 300_000))
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Errorf("%s with 300000 objects: %d %s", path, rec.Code, rec.Body)
		}
	}
	// 100001 empty resource groups: two bytes each on the wire.
	flood := bytes.Repeat([]byte{0x0a, 0x00}, maxOTLPRecords+1)
	for _, path := range []string{"/otlp/v1/traces", "/otlp/v1/logs"} {
		if rec := send(path, contentProtobuf, flood); rec.Code != http.StatusRequestEntityTooLarge {
			t.Errorf("%s with %d resource groups: %d %s", path, maxOTLPRecords+1, rec.Code, rec.Body)
		}
	}
	if len(sink.requests)+len(sink.logs)+len(sink.spans)+len(sink.deploys) != 0 {
		t.Fatal("a refused body stored rows")
	}
}

// blockingSink holds SubmitRequests until release is closed.
type blockingSink struct {
	fakeSink
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (s *blockingSink) SubmitRequests(ctx context.Context, rows []pipeline.RequestRow) error {
	s.once.Do(func() { close(s.entered) })
	<-s.release
	return s.fakeSink.SubmitRequests(ctx, rows)
}

// Calls over ingest.max_concurrent_bodies get 503 with Retry-After at once,
// in the error shape of their endpoint, and the slot is free again after.
func TestMaxConcurrentBodies(t *testing.T) {
	sink := &blockingSink{entered: make(chan struct{}), release: make(chan struct{})}
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000, MaxConcurrentBodies: 1}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)

	first := make(chan int)
	go func() { first <- post(t, mux, "/v1/requests", validRequest, nil).Code }()
	<-sink.entered
	rec := post(t, mux, "/v1/logs", `{"logs":[]}`, nil)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" || !strings.Contains(rec.Body.String(), `"error":"unavailable"`) {
		t.Fatalf("second call while the slot is taken: %d %q %s", rec.Code, rec.Header().Get("Retry-After"), rec.Body)
	}
	rec = otlpPost(t, mux, "/otlp/v1/traces", &coltrace.ExportTraceServiceRequest{})
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Content-Type") != contentProtobuf {
		t.Fatalf("OTLP call while the slot is taken: %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	close(sink.release)
	if code := <-first; code != http.StatusOK {
		t.Fatalf("first call: %d", code)
	}
	if rec := post(t, mux, "/v1/requests", validRequest, nil); rec.Code != http.StatusOK {
		t.Fatalf("after the slot is free: %d %s", rec.Code, rec.Body)
	}
}
