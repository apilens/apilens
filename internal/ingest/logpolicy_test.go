package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"

	"github.com/apilens/apilens/internal/controlplane/logpolicy"
	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/platform/config"
)

// fakeLogPolicies is a policy source that serves a log policy per app next
// to the default privacy policy.
type fakeLogPolicies struct {
	byApp map[uuid.UUID]logpolicy.Policy
	err   error
}

func (fakeLogPolicies) Redactor(context.Context, uuid.UUID, uuid.UUID) (*privacy.Redactor, error) {
	return privacy.Default, nil
}

func (f fakeLogPolicies) LogPolicy(_ context.Context, _, appID uuid.UUID) (logpolicy.Policy, error) {
	return f.byApp[appID], f.err
}

func newLogPolicyEdge(t *testing.T, src PolicySource, sink *fakeSink, stats *memUsage) http.Handler {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry()).
		WithPrivacy(src).WithStats(stats)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return mux
}

func sdkLogs(levels ...string) string {
	var recs []map[string]any
	for _, l := range levels {
		recs = append(recs, map[string]any{"app_id": "storefront", "timestamp": "2026-10-22T11:59:00Z", "level": l, "message": l + " line"})
	}
	b, _ := json.Marshal(map[string]any{"logs": recs})
	return string(b)
}

func otlpLogs(sev ...logspb.SeverityNumber) *collogs.ExportLogsServiceRequest {
	var recs []*logspb.LogRecord
	for _, s := range sev {
		recs = append(recs, &logspb.LogRecord{TimeUnixNano: startNs, SeverityNumber: s,
			Body: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: s.String()}}})
	}
	return &collogs.ExportLogsServiceRequest{ResourceLogs: []*logspb.ResourceLogs{{
		Resource:  &resourcepb.Resource{Attributes: []*commonpb.KeyValue{str("apilens.app", "storefront")}},
		ScopeLogs: []*logspb.ScopeLogs{{LogRecords: recs}},
	}}}
}

func storedLevels(sink *fakeSink) []string {
	var out []string
	for _, l := range sink.logs {
		out = append(out, l.Level)
	}
	return out
}

func wantLevels(t *testing.T, sink *fakeSink, want ...string) {
	t.Helper()
	if got := storedLevels(sink); !slices.Equal(got, want) {
		t.Fatalf("stored levels = %v, want %v", got, want)
	}
}

func wantDropped(t *testing.T, stats *memUsage, want map[string]int64) {
	t.Helper()
	if got := stats.dropped[testApp]; !maps.Equal(got, want) {
		t.Fatalf("dropped by level = %v, want %v", got, want)
	}
}

// With the app's minimum at WARNING, both log endpoints store the WARNING
// and ERROR lines and count the INFO line as dropped at INFO. Dropped lines
// are not rejections.
func TestLogPolicyMinimumLevel(t *testing.T) {
	src := fakeLogPolicies{byApp: map[uuid.UUID]logpolicy.Policy{testApp: {MinLevel: "WARNING"}}}

	t.Run("/v1/logs", func(t *testing.T) {
		sink, stats := &fakeSink{}, &memUsage{}
		h := newLogPolicyEdge(t, src, sink, stats)
		rec := post(t, h, "/v1/logs", sdkLogs("info", "warning", "error", "debug"), nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("code %d %s", rec.Code, rec.Body)
		}
		wantLevels(t, sink, "WARNING", "ERROR")
		wantDropped(t, stats, map[string]int64{"INFO": 1, "DEBUG": 1})
		if len(stats.reasons[testApp]) != 0 {
			t.Errorf("dropped lines counted as rejected: %v", stats.reasons[testApp])
		}
		if got := stats.byApp[testApp]; got.Accepted != 2 || got.Rejected != 0 {
			t.Errorf("counts = %+v, want 2 accepted, 0 rejected", got)
		}
	})

	t.Run("/otlp/v1/logs", func(t *testing.T) {
		sink, stats := &fakeSink{}, &memUsage{}
		h := newLogPolicyEdge(t, src, sink, stats)
		rec := otlpPost(t, h, "/otlp/v1/logs", otlpLogs(
			logspb.SeverityNumber_SEVERITY_NUMBER_INFO, logspb.SeverityNumber_SEVERITY_NUMBER_WARN, logspb.SeverityNumber_SEVERITY_NUMBER_ERROR))
		if rec.Code != http.StatusOK {
			t.Fatalf("code %d %s", rec.Code, rec.Body)
		}
		wantLevels(t, sink, "WARNING", "ERROR")
		wantDropped(t, stats, map[string]int64{"INFO": 1})
		if bytes.Contains(rec.Body.Bytes(), []byte("rejected")) {
			t.Errorf("a dropped line is reported as rejected: %s", rec.Body)
		}
	})
}

// The quota keeps measuring what was sent: bytes are charged for dropped
// lines too.
func TestLogPolicyQuotaCountsWhatWasSent(t *testing.T) {
	src := fakeLogPolicies{byApp: map[uuid.UUID]logpolicy.Policy{testApp: {MinLevel: "ERROR"}}}
	sink, stats := &fakeSink{}, &memUsage{}
	h := newLogPolicyEdge(t, src, sink, stats)
	body := sdkLogs("info", "info", "warning")
	if rec := post(t, h, "/v1/logs", body, nil); rec.Code != http.StatusOK {
		t.Fatalf("code %d %s", rec.Code, rec.Body)
	}
	if len(sink.logs) != 0 {
		t.Fatalf("stored %v, want none", storedLevels(sink))
	}
	if got := stats.bytes[testProject]; got < int64(len(body)) {
		t.Errorf("bytes charged = %d, want at least the body (%d)", got, len(body))
	}
	wantDropped(t, stats, map[string]int64{"INFO": 2, "WARNING": 1})
}

// Project usage counts the log lines stored, not the ones the policy
// dropped, and the bytes of what was stored (message and payload).
func TestLogUsageCountsStoredLines(t *testing.T) {
	src := fakeLogPolicies{byApp: map[uuid.UUID]logpolicy.Policy{testApp: {MinLevel: "WARNING"}}}
	sink, stats := &fakeSink{}, &memUsage{}
	h := newLogPolicyEdge(t, src, sink, stats)
	if rec := post(t, h, "/v1/logs", sdkLogs("info", "warning", "error"), nil); rec.Code != http.StatusOK {
		t.Fatalf("code %d %s", rec.Code, rec.Body)
	}
	var wantBytes int64
	for _, row := range sink.logs {
		wantBytes += int64(len(row.Message) + len(row.Payload))
	}
	got := stats.logs[testProject]
	if got.Logs != 2 || got.LogBytes != wantBytes || wantBytes == 0 {
		t.Errorf("log usage = %+v, want 2 lines and %d bytes", got, wantBytes)
	}
}

// ERROR and above are never dropped, whatever the stored minimum says, and a
// policy that cannot be read stores everything.
func TestLogPolicyNeverHidesErrorsAndFailsOpen(t *testing.T) {
	sink, stats := &fakeSink{}, &memUsage{}
	h := newLogPolicyEdge(t, fakeLogPolicies{byApp: map[uuid.UUID]logpolicy.Policy{testApp: {MinLevel: "CRITICAL"}}}, sink, stats)
	post(t, h, "/v1/logs", sdkLogs("error", "critical", "warning"), nil)
	wantLevels(t, sink, "ERROR", "CRITICAL")

	sink, stats = &fakeSink{}, &memUsage{}
	h = newLogPolicyEdge(t, fakeLogPolicies{err: errors.New("down")}, sink, stats)
	if rec := post(t, h, "/v1/logs", sdkLogs("debug", "info"), nil); rec.Code != http.StatusOK {
		t.Fatalf("code %d %s", rec.Code, rec.Body)
	}
	wantLevels(t, sink, "DEBUG", "INFO")
	if len(stats.dropped) != 0 {
		t.Errorf("dropped = %v, want none", stats.dropped)
	}
}

// A source that has no log policies (older wiring) stores everything.
func TestLogPolicyAbsentSourceStoresEverything(t *testing.T) {
	sink, stats := &fakeSink{}, &memUsage{}
	h := newLogPolicyEdge(t, fakePolicies{}, sink, stats)
	post(t, h, "/v1/logs", sdkLogs("debug", "info"), nil)
	wantLevels(t, sink, "DEBUG", "INFO")
}

type logLine struct{ level, logger, message string }

func sdkLines(lines ...logLine) string {
	var recs []map[string]any
	for _, l := range lines {
		recs = append(recs, map[string]any{"app_id": "storefront", "timestamp": "2026-10-22T11:59:00Z", "level": l.level, "message": l.message, "logger_name": l.logger})
	}
	b, _ := json.Marshal(map[string]any{"logs": recs})
	return string(b)
}

func otlpLines(lines ...logLine) *collogs.ExportLogsServiceRequest {
	sev := map[string]logspb.SeverityNumber{"INFO": logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "ERROR": logspb.SeverityNumber_SEVERITY_NUMBER_ERROR}
	var scopes []*logspb.ScopeLogs
	for _, l := range lines {
		scopes = append(scopes, &logspb.ScopeLogs{
			Scope: &commonpb.InstrumentationScope{Name: l.logger},
			LogRecords: []*logspb.LogRecord{{TimeUnixNano: startNs, SeverityNumber: sev[l.level],
				Body: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: l.message}}}},
		})
	}
	return &collogs.ExportLogsServiceRequest{ResourceLogs: []*logspb.ResourceLogs{{
		Resource:  &resourcepb.Resource{Attributes: []*commonpb.KeyValue{str("apilens.app", "storefront")}},
		ScopeLogs: scopes,
	}}}
}

// Drop rules by logger, exact message and message glob remove matching
// lines below ERROR on both endpoints and count them at their level; an
// ERROR line from the dropped logger, or with the dropped message, is stored.
func TestLogPolicyDropRules(t *testing.T) {
	pol := logpolicy.Compile(logpolicy.Policy{Rules: []logpolicy.Rule{
		{Kind: logpolicy.KindLogger, Pattern: "urllib3"},
		{Kind: logpolicy.KindMessageExact, Pattern: "cache miss"},
		{Kind: logpolicy.KindMessageGlob, Pattern: "health check *"},
	}})
	src := fakeLogPolicies{byApp: map[uuid.UUID]logpolicy.Policy{testApp: pol}}
	lines := []logLine{
		{"INFO", "urllib3.connectionpool", "Starting new HTTPS connection"},
		{"INFO", "app", "cache miss"},
		{"INFO", "app", "health check /ping"},
		{"INFO", "app", "kept"},
		{"ERROR", "urllib3", "connection failed"},
		{"ERROR", "app", "cache miss"},
		{"ERROR", "app", "health check failed"},
	}
	wantMessages := []string{"kept", "connection failed", "cache miss", "health check failed"}

	messages := func(sink *fakeSink) []string {
		var out []string
		for _, l := range sink.logs {
			out = append(out, l.Message)
		}
		return out
	}

	t.Run("/v1/logs", func(t *testing.T) {
		sink, stats := &fakeSink{}, &memUsage{}
		h := newLogPolicyEdge(t, src, sink, stats)
		if rec := post(t, h, "/v1/logs", sdkLines(lines...), nil); rec.Code != http.StatusOK {
			t.Fatalf("code %d %s", rec.Code, rec.Body)
		}
		if got := messages(sink); !slices.Equal(got, wantMessages) {
			t.Fatalf("stored = %v, want %v", got, wantMessages)
		}
		wantDropped(t, stats, map[string]int64{"INFO": 3})
		if len(stats.reasons[testApp]) != 0 {
			t.Errorf("dropped lines counted as rejected: %v", stats.reasons[testApp])
		}
	})

	t.Run("/otlp/v1/logs", func(t *testing.T) {
		sink, stats := &fakeSink{}, &memUsage{}
		h := newLogPolicyEdge(t, src, sink, stats)
		if rec := otlpPost(t, h, "/otlp/v1/logs", otlpLines(lines...)); rec.Code != http.StatusOK {
			t.Fatalf("code %d %s", rec.Code, rec.Body)
		}
		if got := messages(sink); !slices.Equal(got, wantMessages) {
			t.Fatalf("stored = %v, want %v", got, wantMessages)
		}
		wantDropped(t, stats, map[string]int64{"INFO": 3})
	})
}
