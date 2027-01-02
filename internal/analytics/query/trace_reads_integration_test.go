//go:build integration

package query_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

type summaryRead struct {
	Start      time.Time `json:"start"`
	DurationMs float64   `json:"duration_ms"`
	Status     string    `json:"status"`
	Spans      uint64    `json:"spans"`
	Errors     uint64    `json:"errors"`
	Logs       uint64    `json:"logs"`
	Issues     uint64    `json:"issues"`
	Release    string    `json:"release"`
	Client     string    `json:"client"`
	Browser    *struct {
		ViewPath       string     `json:"view_path"`
		BrowserName    string     `json:"browser_name"`
		BrowserVersion string     `json:"browser_version"`
		ViewStart      *time.Time `json:"view_start"`
		Call           struct {
			SpanID     string    `json:"span_id"`
			Method     string    `json:"method"`
			URLPath    string    `json:"url_path"`
			StatusCode int       `json:"status_code"`
			Start      time.Time `json:"start"`
			DurationMs float64   `json:"duration_ms"`
		} `json:"call"`
		Vitals         []struct {
			Name  string  `json:"name"`
			Value float64 `json:"value"`
		} `json:"vitals"`
	} `json:"browser"`
	HasRoot        bool     `json:"has_root"`
	RootName       string   `json:"root_name"`
	RootStatusCode uint16   `json:"root_status_code"`
	Environment    string   `json:"environment"`
	Services       []string `json:"services"`
	DBCalls        uint64   `json:"db_calls"`
	DBMs           float64  `json:"db_ms"`
	HTTPCalls      uint64   `json:"http_calls"`
	HTTPMs         float64  `json:"http_ms"`
	Requests       []struct {
		Path string `json:"path"`
		Deps *struct {
			Estimated bool `json:"estimated"`
		} `json:"deps"`
	} `json:"requests"`
	Attribution struct {
		Kind             string `json:"kind"`
		JobName          string `json:"job_name"`
		Path             string `json:"path"`
		DetailSampledOut bool   `json:"detail_sampled_out"`
	} `json:"attribution"`
	PerformanceIssues []perfFinding `json:"performance_issues"`
	RangeLimited      bool          `json:"range_limited"`
}

type lightRead struct {
	Spans []struct {
		SpanID       string `json:"span_id"`
		DepKind      string `json:"dep_kind"`
		HasException bool   `json:"has_exception"`
	} `json:"spans"`
	Logs []struct {
		ID               string `json:"id"`
		SpanID           string `json:"span_id"`
		Message          string `json:"message"`
		MessageTruncated bool   `json:"message_truncated"`
		Exception        bool   `json:"exception"`
	} `json:"logs"`
	SpansTruncated bool `json:"spans_truncated"`
	LogsTruncated  bool `json:"logs_truncated"`
	RangeLimited   bool `json:"range_limited"`
}

func (l lightRead) raised() []string {
	var ids []string
	for _, s := range l.Spans {
		if s.HasException {
			ids = append(ids, s.SpanID)
		}
	}
	return ids
}

type findRead struct {
	SpanIDs      []string `json:"span_ids"`
	Total        uint64   `json:"total"`
	RangeLimited bool     `json:"range_limited"`
}

// The spans of the traces below, named by what they are for.
const (
	readRoot  = "00000000000000a1"
	readDB    = "00000000000000a2"
	readHTTP  = "00000000000000a3"
	readOTel  = "00000000000000a4"
	readChild = "00000000000000a5"
	// These two start last and have the smallest ids, so an order by id shows.
	readTypeEvent    = "0000000000000092"
	readMessageEvent = "0000000000000091"
	readEventOnly    = "0000000000000090"
)

// TestTraceReads checks the reads of one trace in parts (ADR 0028) against a
// failed request with every kind of row, and against the traces that lack
// some of them. Another project holds the same trace id throughout.
func TestTraceReads(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-40 * time.Minute).Truncate(time.Millisecond)
	const (
		failed  = "a0000000000000000000000000000001"
		sampled = "a0000000000000000000000000000002"
		job     = "a0000000000000000000000000000003"
		logOnly = "a0000000000000000000000000000004"
		foreign = "a0000000000000000000000000000005"
		noRoot  = "a0000000000000000000000000000006"
	)
	longMessage := strings.Repeat("é", 299) + "xyz"

	span := func(trace, id, parent, name string, offset time.Duration, ms float64) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(offset), TraceID: trace,
			SpanID: id, ParentSpanID: parent, Name: name, Kind: "internal", ServiceName: "storefront", DurationMs: ms, Status: "ok",
			RootMethod: "POST", RootPath: "/v1/charges", ConsumerID: "acme", Attribution: "request"}
	}
	root := span(failed, readRoot, "", "POST /v1/charges", 0, 900.123)
	root.Status, root.StatusCode, root.Kind = "error", 500, "server"
	root.StatusMessage = "charge failed"
	root.Attributes = map[string]string{"http.route": "/v1/charges", "exception.stacktrace": "at needle_in_attribute"}
	root.Links = []pipeline.SpanLink{{TraceID: job, SpanID: readRoot}}
	root.Release = "2026.12.30"
	db := span(failed, readDB, readRoot, "SELECT payment_methods", 10*time.Millisecond, 120.5)
	db.DepKind, db.DepSystem, db.DepTarget, db.DepOperation = "db", "postgresql", "shop", "SELECT"
	db.Attributes = map[string]string{"db.statement": "SELECT * FROM cards WHERE rate = '100%_off'"}
	call := span(failed, readHTTP, readRoot, "POST api.stripe.com", 200*time.Millisecond, 400)
	call.DepKind, call.DepSystem, call.DepTarget, call.DepOperation = "http", "http", "api.stripe.com", "POST"
	call.Status, call.ServiceName = "error", ""
	otel := span(failed, readOTel, readRoot, "ledger.reserve", 300*time.Millisecond, 5)
	otel.ServiceName = "ledger"
	otel.Events = []pipeline.SpanEventRow{{Time: at, Name: "exception", Attributes: map[string]string{
		"exception.type": "LedgerError", "exception.message": "balance locked", "exception.stacktrace": "at needle_in_event",
	}}, {Time: at, Name: "retry", Attributes: map[string]string{"exception.message": "not an exception event"}}}
	child := span(failed, readChild, readRoot, "respond", 400*time.Millisecond, 1)
	typeEvent := span(failed, readTypeEvent, readRoot, "notify", 460*time.Millisecond, 1)
	typeEvent.Events = []pipeline.SpanEventRow{{Time: at, Name: "exception", Attributes: map[string]string{"exception.type": "QueueFullError"}}}
	messageEvent := span(failed, readMessageEvent, readRoot, "notify", 470*time.Millisecond, 1)
	messageEvent.Events = []pipeline.SpanEventRow{{Time: at, Name: "exception", Attributes: map[string]string{"exception.message": "mailbox gone"}}}
	// The Python SDK's OpenTelemetry exporter sends the event and no log.
	eventOnly := span(failed, readEventOnly, readRoot, "publish", 480*time.Millisecond, 1)
	eventOnly.Events = []pipeline.SpanEventRow{{Time: at, Name: "exception", Attributes: map[string]string{
		"exception.type": "BrokerError", "exception.message": "connection refused"}}}
	// Work the request left behind started before it.
	early := span(failed, "00000000000000a0", "", "queue.wait", -30*time.Minute, 2)

	jobRoot := span(job, readRoot, "", "nightly-digest", 0, 50)
	jobRoot.Attribution, jobRoot.RootMethod, jobRoot.RootPath, jobRoot.ConsumerID = "job", "", "nightly-digest", ""
	// Its root was not stored, and one span claims more than the day it counts for.
	orphan, endless := span(noRoot, readDB, readRoot, "step", 0, 100), span(noRoot, readHTTP, readRoot, "stuck", time.Second, 30*3600*1000)
	theirSpan := span(failed, readRoot, "", "secret name", 0, 7777)
	theirOwn := span(foreign, readRoot, "", "secret name", 0, 7777)
	for _, s := range []*pipeline.SpanRow{&theirSpan, &theirOwn} {
		s.ProjectID, s.AppID = theirs.ProjectID, theirs.AppID
	}
	if err := ins.Spans(ctx, []pipeline.SpanRow{root, db, call, otel, child, typeEvent, messageEvent, eventOnly, early, jobRoot, orphan, endless, theirSpan, theirOwn}); err != nil {
		t.Fatal(err)
	}

	log := func(trace, spanID, logger, message string, offset time.Duration) pipeline.LogRow {
		return pipeline.LogRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(offset), Level: "INFO",
			Message: message, LoggerName: logger, TraceID: trace, SpanID: spanID, LogID: uuid.Must(uuid.NewV7())}
	}
	raised := log(failed, readRoot, "apilens.exception", "CardDeclinedError: card_declined", 500*time.Millisecond)
	raised.Level, raised.Payload = "ERROR", "at needle_in_payload"
	raised.Attributes = map[string]string{"exception.type": "CardDeclinedError", "exception.message": "card_declined"}
	raised.Fingerprint, raised.FingerprintVersion = "fp-card", 1
	oddType := log(failed, readRoot, "apilens.exception", "Error: plain value", 501*time.Millisecond)
	oddType.Attributes = map[string]string{"exception.type": "WeirdThing"}
	typeOnly := log(failed, readRoot, "apilens.exception", "TimeoutError", 502*time.Millisecond)
	messageOnly := log(failed, readRoot, "apilens.exception", "went wrong without a type", 502*time.Millisecond)
	// OTLP ingest stores an exception as an event and as a log.
	twice := log(failed, readOTel, "apilens.exception", "LedgerError: balance locked", 300*time.Millisecond)
	noID := log(failed, readDB, "app", "stored without a log id", 503*time.Millisecond)
	noID.LogID = uuid.Nil
	// An INFO log is no issue, whatever its fingerprint.
	noID.Fingerprint, noID.FingerprintVersion = "fp-info", 1
	// The rows that must not count name a span nothing else marks.
	theirLog := log(failed, readChild, "apilens.exception", "SecretError: their failure", 0)
	theirLog.ProjectID, theirLog.AppID = theirs.ProjectID, theirs.AppID
	theirLog.Level, theirLog.Fingerprint, theirLog.FingerprintVersion = "ERROR", "fp-theirs", 1
	if err := ins.Logs(ctx, []pipeline.LogRow{
		raised, oddType, typeOnly, messageOnly, twice, noID, theirLog,
		log(failed, readDB, "app", longMessage, 100*time.Millisecond),
		log(failed, "", "apilens.exception", "OrphanError: names no span", 504*time.Millisecond),
		log(failed, "00000000000000ff", "apilens.exception", "LostError: span not stored", 505*time.Millisecond),
		log(job, readChild, "apilens.exception", "JobError: other trace", 0),
		log(logOnly, "", "app", "only a log", time.Second),
	}); err != nil {
		t.Fatal(err)
	}

	request := func(trace string, status uint16, keep bool) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "POST",
			Path: "/v1/charges", StatusCode: status, ResponseTimeMs: 900, TraceID: trace, SpanID: readRoot, ConsumerID: "acme", Sampled: keep,
			Deps: []pipeline.Dependency{{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: 1, TotalMs: 120.5, MaxMs: 120.5}}}
	}
	failedReq, sampledReq := request(failed, 500, true), request(sampled, 200, false)
	failedReq.UserAgent = "Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/139.0"
	sampledReq.Release = "2026.12.29"
	if err := ins.Requests(ctx, []pipeline.RequestRow{failedReq, sampledReq}); err != nil {
		t.Fatal(err)
	}
	// The browser page whose fetch carried the failed trace, and that view's vitals (the later LCP wins).
	view := uuid.Must(uuid.NewV7())
	rum := func(typ, id string, offset time.Duration) pipeline.RumEventRow {
		return pipeline.RumEventRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(offset), Type: typ, EventID: id,
			SessionID: view, ViewID: view, ViewPath: "/checkout", BrowserName: "Firefox", BrowserVersion: "139", OSName: "macOS", SamplingWeight: 1}
	}
	fetch := rum("resource", "r1", 0)
	fetch.Method, fetch.URLPath, fetch.TraceID, fetch.SpanID, fetch.StatusCode, fetch.DurationMs = "POST", "/v1/charges", failed, readRoot, 502, 930
	lcpOld, lcp, cls := rum("vital", "v1", -time.Second), rum("vital", "v1", -500*time.Millisecond), rum("vital", "v2", 0)
	lcpOld.VitalName, lcpOld.VitalValue = "LCP", 9000
	lcp.VitalName, lcp.VitalValue = "LCP", 2100
	cls.VitalName, cls.VitalValue = "CLS", 0.05
	page := rum("view", "p1", -2*time.Second)
	if err := ins.RumEvents(ctx, []pipeline.RumEventRow{page, fetch, lcpOld, lcp, cls}); err != nil {
		t.Fatal(err)
	}
	if err := conn.Exec(ctx, `INSERT INTO api_perf_issue_events (project_id, app_id, environment, timestamp, detected_at, detector,
		fingerprint_version, fingerprint, trace_id, parent_span_id, span_id, calls, total_ms, subject)
		VALUES (?, ?, 'production', ?, ?, 'slow_query', 1, 'f1', ?, ?, ?, 1, 120.5, 'SELECT cards')`,
		mine.ProjectID, mine.AppID, at, at, failed, readRoot, readDB); err != nil {
		t.Fatal(err)
	}

	path := func(trace, part string) string { return "/api/v1/traces/" + trace + part }
	hint := "start=" + url.QueryEscape(at.Format(time.RFC3339))

	t.Run("summary of a failed request", func(t *testing.T) {
		var s summaryRead
		if code := get(mine.ReadKey, path(failed, "/summary"), &s); code != 200 {
			t.Fatalf("summary = %d", code)
		}
		if s.Spans != 9 || s.Errors != 2 || s.Logs != 9 || s.Status != "error" || !s.HasRoot || s.DurationMs != 900.12 || s.RootStatusCode != 500 ||
			s.Environment != "production" || !slices.Equal(s.Services, []string{"ledger", "storefront"}) || !s.Start.Equal(early.Timestamp) ||
			s.DBCalls != 1 || s.DBMs != 120.5 || s.HTTPCalls != 1 || s.HTTPMs != 400 {
			t.Errorf("summary = %+v", s)
		}
		if len(s.Requests) != 1 || s.Requests[0].Path != "/v1/charges" || s.Requests[0].Deps == nil || s.Requests[0].Deps.Estimated || s.Attribution.Kind != "request" || s.Attribution.Path != "/v1/charges" {
			t.Errorf("requests = %+v, attribution = %+v", s.Requests, s.Attribution)
		}
		if len(s.PerformanceIssues) != 1 || s.PerformanceIssues[0].SpanID != readDB {
			t.Errorf("findings = %+v", s.PerformanceIssues)
		}
		if s.Issues != 1 || s.Release != "2026.12.30" || !strings.Contains(s.Client, "Firefox/139.0") {
			t.Errorf("issues, release, client = %d %q %q", s.Issues, s.Release, s.Client)
		}
		if b := s.Browser; b == nil || b.ViewPath != "/checkout" || b.BrowserName != "Firefox" || len(b.Vitals) != 2 || b.Vitals[0].Name != "CLS" || b.Vitals[1].Name != "LCP" || b.Vitals[1].Value != 2100 {
			t.Errorf("browser = %+v", s.Browser)
		} else if b.ViewStart == nil || !b.ViewStart.Equal(at.Add(-2*time.Second).Truncate(time.Millisecond)) {
			t.Errorf("view start = %v, want %v", b.ViewStart, at.Add(-2*time.Second))
		} else if c := b.Call; c.SpanID != readRoot || c.Method != "POST" || c.URLPath != "/v1/charges" || c.StatusCode != 502 || c.DurationMs != 930 || !c.Start.Equal(at.Truncate(time.Millisecond)) {
			t.Errorf("browser call = %+v", c)
		}
	})

	t.Run("the list says the same", func(t *testing.T) {
		var list struct {
			Traces []struct {
				TraceID        string    `json:"trace_id"`
				Start          time.Time `json:"start"`
				DurationMs     float64   `json:"duration_ms"`
				Spans          uint64    `json:"spans"`
				Errors         uint64    `json:"errors"`
				RootName       string    `json:"root_name"`
				RootStatusCode uint16    `json:"root_status_code"`
				Services       []string  `json:"services"`
				DBCalls        uint64    `json:"db_calls"`
				DBMs           float64   `json:"db_ms"`
				HTTPCalls      uint64    `json:"http_calls"`
				HTTPMs         float64   `json:"http_ms"`
			} `json:"traces"`
		}
		if code := get(mine.ReadKey, "/api/v1/traces?range=6h", &list); code != 200 {
			t.Fatalf("list = %d", code)
		}
		// A root span gives the duration; without one, the first start and the last end do.
		for trace, ms := range map[string]float64{failed: 900.12, noRoot: 24*3600*1000 + 1000} {
			var s summaryRead
			if code := get(mine.ReadKey, path(trace, "/summary"), &s); code != 200 || s.DurationMs != ms || s.HasRoot != (trace == failed) {
				t.Errorf("summary of %s = %d %+v, want %v ms", trace, code, s, ms)
			}
			listed := false
			for _, l := range list.Traces {
				if l.TraceID != trace {
					continue
				}
				listed = true
				if !l.Start.Equal(s.Start) || l.DurationMs != s.DurationMs || l.Spans != s.Spans || l.Errors != s.Errors ||
					l.RootName != s.RootName || l.RootStatusCode != s.RootStatusCode || !slices.Equal(l.Services, s.Services) ||
					l.DBCalls != s.DBCalls || l.DBMs != s.DBMs || l.HTTPCalls != s.HTTPCalls || l.HTTPMs != s.HTTPMs {
					t.Errorf("list says %+v, summary %+v", l, s)
				}
			}
			if !listed {
				t.Errorf("the list lacks %s", trace)
			}
		}
	})

	t.Run("summaries of traces that lack rows", func(t *testing.T) {
		var s summaryRead
		if code := get(mine.ReadKey, path(sampled, "/summary"), &s); code != 200 || s.Spans != 0 || !s.Attribution.DetailSampledOut || s.DurationMs != 900 || s.Services == nil ||
			s.Release != "2026.12.29" || s.Browser != nil || s.Issues != 0 {
			t.Errorf("sampled out = %d %+v", code, s)
		}
		s = summaryRead{}
		if code := get(mine.ReadKey, path(job, "/summary"), &s); code != 200 || s.Attribution.Kind != "job" || s.Attribution.JobName != "nightly-digest" || s.Spans != 1 {
			t.Errorf("job = %d %+v", code, s)
		}
		s = summaryRead{}
		if code := get(mine.ReadKey, path(logOnly, "/summary"), &s); code != 200 || s.Logs != 1 || s.Spans != 0 || s.Attribution.Kind != "unattributed" ||
			!s.Start.Equal(at.Add(time.Second)) || s.Environment != "production" {
			t.Errorf("logs only = %d %+v", code, s)
		}
	})

	t.Run("light trace", func(t *testing.T) {
		var raw map[string]json.RawMessage
		if code := get(mine.ReadKey, path(failed, "/spans"), &raw); code != 200 {
			t.Fatalf("light = %d", code)
		}
		var spans []map[string]any
		if err := json.Unmarshal(raw["spans"], &spans); err != nil || len(spans) != 9 {
			t.Fatalf("spans = %d %v", len(spans), err)
		}
		want := []string{"dep_kind", "duration_ms", "has_exception", "kind", "name", "parent_span_id", "service_name", "span_id", "start", "status", "status_code"}
		var keys []string
		for k := range spans[0] {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		if !slices.Equal(keys, want) {
			t.Errorf("span fields = %v, want %v", keys, want)
		}
		for _, sp := range spans {
			if sp["span_id"] != readHTTP {
				continue
			}
			if sp["parent_span_id"] != readRoot || sp["name"] != "POST api.stripe.com" || sp["kind"] != "internal" || sp["service_name"] != "" ||
				sp["start"] != call.Timestamp.Format(time.RFC3339Nano) || sp["duration_ms"] != 400.0 || sp["status"] != "error" ||
				sp["status_code"] != 0.0 || sp["dep_kind"] != "http" || sp["has_exception"] != false {
				t.Errorf("span = %v", sp)
			}
		}
		var logs []map[string]any
		if err := json.Unmarshal(raw["logs"], &logs); err != nil || len(logs) == 0 || logs[0]["span_id"] != readDB || logs[0]["level"] != "INFO" ||
			logs[0]["timestamp"] != at.Add(100*time.Millisecond).Format(time.RFC3339Nano) {
			t.Errorf("first log = %v %v", logs, err)
		}
		for _, heavy := range []string{"needle_in", "db.statement", "charge failed", "stacktrace"} {
			if strings.Contains(string(raw["spans"])+string(raw["logs"]), heavy) {
				t.Errorf("the light trace carries %q", heavy)
			}
		}

		var l lightRead
		get(mine.ReadKey, path(failed, "/spans"), &l)
		if got := l.raised(); !slices.Equal(got, []string{readRoot, readOTel, readTypeEvent, readMessageEvent, readEventOnly}) {
			t.Errorf("spans with an exception = %v, want the request's span (its logs) and those with an event", got)
		}
		if l.SpansTruncated || l.LogsTruncated || len(l.Logs) != 9 {
			t.Errorf("logs = %d, truncated %v %v", len(l.Logs), l.SpansTruncated, l.LogsTruncated)
		}
		exceptions := 0
		for _, g := range l.Logs {
			if g.Exception {
				exceptions++
			}
			if plain := g.SpanID == readDB; g.Exception == plain {
				t.Errorf("log %q has exception %v", g.Message, g.Exception)
			}
			var full struct {
				Log struct {
					Message string `json:"message"`
				} `json:"log"`
			}
			if code := get(mine.ReadKey, "/api/v1/logs/"+g.ID, &full); code != 200 || !strings.HasPrefix(full.Log.Message, g.Message) {
				t.Errorf("log %q opens as %d %q", g.Message, code, full.Log.Message)
			}
			if long := full.Log.Message == longMessage; g.MessageTruncated != long || (long && g.Message != longMessage[:len(longMessage)-2]) {
				t.Errorf("message of %d bytes, truncated %v", len(g.Message), g.MessageTruncated)
			}
		}
		if exceptions != 7 {
			t.Errorf("%d exception logs, want 7", exceptions)
		}
		l = lightRead{}
		if code := get(mine.ReadKey, path(logOnly, "/spans"), &l); code != 200 || l.Spans == nil || len(l.Spans) != 0 || len(l.Logs) != 1 {
			t.Errorf("logs only = %d %+v", code, l)
		}
	})

	t.Run("one span", func(t *testing.T) {
		type spanRead struct {
			Span struct {
				Name          string            `json:"name"`
				StatusMessage string            `json:"status_message"`
				Attributes    map[string]string `json:"attributes"`
				Events        []struct {
					Time       time.Time         `json:"time"`
					Name       string            `json:"name"`
					Attributes map[string]string `json:"attributes"`
				} `json:"events"`
				Links []struct {
					TraceID string `json:"trace_id"`
					SpanID  string `json:"span_id"`
				} `json:"links"`
			} `json:"span"`
		}
		var s spanRead
		if code := get(mine.ReadKey, path(failed, "/spans/"+readRoot), &s); code != 200 || s.Span.Name != "POST /v1/charges" ||
			s.Span.StatusMessage != "charge failed" || s.Span.Attributes["http.route"] != "/v1/charges" || len(s.Span.Links) != 1 || s.Span.Links[0].TraceID != job || s.Span.Links[0].SpanID != readRoot {
			t.Errorf("root = %d %+v", code, s)
		}
		s = spanRead{}
		if code := get(mine.ReadKey, path(failed, "/spans/"+readOTel), &s); code != 200 || len(s.Span.Events) != 2 || !s.Span.Events[0].Time.Equal(at) ||
			s.Span.Events[0].Name != "exception" || s.Span.Events[1].Name != "retry" ||
			s.Span.Events[0].Attributes["exception.stacktrace"] != "at needle_in_event" {
			t.Errorf("events = %d %+v", code, s)
		}
		s = spanRead{}
		if code := get(mine.ReadKey, path(failed, "/spans/"+readChild), &s); code != 200 || s.Span.Attributes == nil || s.Span.Events == nil || s.Span.Links == nil {
			t.Errorf("bare span = %d %+v, want empty lists, not null", code, s)
		}
	})

	t.Run("search", func(t *testing.T) {
		for q, want := range map[string][]string{
			"PAYMENT_methods":                  {readDB},                          // name
			"DB.State":                         {readDB},                          // attribute name
			"from CARDS":                       {readDB},                          // attribute value
			"  stripe  ":                       {readHTTP},                        // trimmed
			"100%_off'":                        {readDB},                          // plain text, not a pattern
			"1__%":                             {},                                // so these are no wildcards
			"post":                             {readRoot, readHTTP},              // time order
			"card_DECLINED":                    {readRoot},                        // exception log: message
			"carddeclinederror: card_declined": {readRoot},                        // both parts
			"weirdthing":                       {readRoot},                        // type kept in the attribute only
			"TimeoutError":                     {readRoot},                        // no message
			"notify":                           {readTypeEvent, readMessageEvent}, // time order, not id order
			"ledgererror":                      {readOTel},                        // stored as an event and a log: one match
			"balance LOCKED":                   {readOTel},
			"brokerERROR":                      {readEventOnly}, // event only: type, message, both
			"CONNECTION refused":               {readEventOnly},
			"brokererror: connection REFUSED":  {readEventOnly},
			"queuefull":                        {readTypeEvent},    // event with a type only
			"mailbox GONE":                     {readMessageEvent}, // event with a message only
			"without a type":                   {readRoot},         // log with a message only
			"ledgererror: BALANCE locked":      {readOTel},         // exception event
			"needle_in":                        {},                 // stack traces: payload, event, attribute
			"not an exception event":           {},
			"OrphanError":                      {},
			"LostError":                        {},
			"JobError":                         {},
			"SecretError":                      {},
			"secret name":                      {},
			"nothing like it":                  {},
		} {
			for _, h := range []string{"", "&" + hint} {
				var f findRead
				if code := get(mine.ReadKey, path(failed, "/search?q="+url.QueryEscape(q)+h), &f); code != 200 || f.SpanIDs == nil ||
					!slices.Equal(f.SpanIDs, want) || f.Total != uint64(len(want)) {
					t.Errorf("search %q%s = %d %+v, want %v", q, h, code, f, want)
				}
			}
		}
		for _, q := range []string{"x", "%20x%20", ""} {
			if code := get(mine.ReadKey, path(failed, "/search?q="+q), nil); code != 422 {
				t.Errorf("search %q = %d, want 422", q, code)
			}
		}
		if code := get(mine.ReadKey, path(failed, "/search"), nil); code != 422 {
			t.Errorf("search without q = %d, want 422", code)
		}
	})

	t.Run("projects are apart", func(t *testing.T) {
		var s summaryRead
		if code := get(theirs.ReadKey, path(failed, "/summary"), &s); code != 200 || s.Spans != 1 || s.Logs != 1 || s.RootName != "secret name" || len(s.Requests) != 0 || len(s.PerformanceIssues) != 0 {
			t.Errorf("their summary = %d %+v", code, s)
		}
		var l lightRead
		if code := get(theirs.ReadKey, path(failed, "/spans"), &l); code != 200 || len(l.Spans) != 1 || len(l.Logs) != 1 {
			t.Errorf("their light trace = %d %+v", code, l)
		}
		var f findRead
		if code := get(theirs.ReadKey, path(failed, "/search?q=card_declined"), &f); code != 200 || f.Total != 0 {
			t.Errorf("their search = %d %+v", code, f)
		}
		if code := get(theirs.ReadKey, path(failed, "/search?q=secret"), &f); code != 200 || f.Total != 1 || !slices.Equal(f.SpanIDs, []string{readRoot}) {
			t.Errorf("their search of their own span = %d %+v", code, f)
		}
		var one struct {
			Span struct {
				Name string `json:"name"`
			} `json:"span"`
		}
		if code := get(theirs.ReadKey, path(failed, "/spans/"+readRoot), &one); code != 200 || one.Span.Name != "secret name" {
			t.Errorf("their span of the same id = %d %q", code, one.Span.Name)
		}
		if code := get(theirs.ReadKey, path(failed, "/spans/"+readDB), nil); code != 404 {
			t.Errorf("their read of my span = %d, want 404", code)
		}
	})

	t.Run("refusals", func(t *testing.T) {
		parts := []string{"/summary", "/spans", "/spans/" + readRoot, "/search?q=secret"}
		const unknown = "affffffffffffffffffffffffffffff1"
		for _, part := range parts {
			for name, c := range map[string]struct {
				key, trace string
				want       int
			}{
				"another project's trace": {mine.ReadKey, foreign, 404}, "unknown trace": {mine.ReadKey, unknown, 404},
				"malformed trace id": {mine.ReadKey, "nope", 422}, "ingest key": {mine.APIKey, failed, 403}, "no key": {"", failed, 401},
			} {
				if code := get(c.key, path(c.trace, part), nil); code != c.want {
					t.Errorf("%s, %s = %d, want %d", part, name, code, c.want)
				}
			}
			sep := "?"
			if strings.Contains(part, "?") {
				sep = "&"
			}
			if code := get(mine.ReadKey, path(failed, part)+sep+"start=yesterday", nil); code != 422 {
				t.Errorf("%s with a bad start = %d, want 422", part, code)
			}
			if code := get(mine.ReadKey, path(unknown, part)+sep+hint, nil); code != 404 {
				t.Errorf("%s of an unknown trace with a hint = %d, want 404", part, code)
			}
		}
		if code := get(mine.ReadKey, path(failed, "/spans/00000000000000ff"), nil); code != 404 {
			t.Errorf("unknown span = %d, want 404", code)
		}
		if code := get(mine.ReadKey, path(failed, "/spans/xyz"), nil); code != 422 {
			t.Errorf("malformed span id = %d, want 422", code)
		}
	})

	t.Run("start is a hint", func(t *testing.T) {
		far := "start=" + url.QueryEscape(at.Add(-7*24*time.Hour).Format(time.RFC3339))
		for name, h := range map[string]string{"the request's own time": hint, "a week off": far} {
			var s summaryRead
			var l lightRead
			var f findRead
			a, b := get(mine.ReadKey, path(failed, "/summary?"+h), &s), get(mine.ReadKey, path(failed, "/spans?"+h), &l)
			c, d := get(mine.ReadKey, path(failed, "/search?q=card_declined&"+h), &f), get(mine.ReadKey, path(failed, "/spans/"+readDB+"?"+h), nil)
			if a != 200 || b != 200 || c != 200 || d != 200 || s.Spans != 9 || s.Logs != 9 || len(s.Requests) != 1 || len(s.PerformanceIssues) != 1 ||
				len(l.Spans) != 9 || len(l.Logs) != 9 || f.Total != 1 {
				t.Errorf("%s: %d %d %d %d, %d spans, %d logs, light %d/%d, %d found", name, a, b, c, d, s.Spans, s.Logs, len(l.Spans), len(l.Logs), f.Total)
			}
			for _, part := range []string{"/summary?", "/spans?", "/spans/" + readDB + "?", "/search?q=card_declined&"} {
				var plain, hinted map[string]json.RawMessage
				get(mine.ReadKey, path(failed, part), &plain)
				get(mine.ReadKey, path(failed, part+h), &hinted)
				// Only the hint near the trace narrows what is read, and says so.
				if limited, ok := plain["range_limited"]; ok && (string(limited) != "false" || string(hinted["range_limited"]) != fmt.Sprint(h == hint)) {
					t.Errorf("%s, %s: range_limited %s, without the hint %s", name, part, hinted["range_limited"], limited)
				}
				delete(plain, "range_limited")
				delete(hinted, "range_limited")
				if len(plain) == 0 || !reflect.DeepEqual(plain, hinted) {
					t.Errorf("%s, %s answers %s, without the hint %s", name, part, hinted, plain)
				}
			}
		}
	})
}

// TestTraceReadsLongTrace checks a trace with rows three days apart: a hint
// near one end reads only that end and says so, for every kind of row.
func TestTraceReadsLongTrace(t *testing.T) {
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	const trace = "e0000000000000000000000000000001"
	late := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
	early := late.Add(-3 * 24 * time.Hour)
	ids := map[time.Time]string{early: readRoot, late: readChild}
	for at, id := range ids {
		if err := ins.Spans(ctx, []pipeline.SpanRow{{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, TraceID: trace,
			SpanID: id, ParentSpanID: "00000000000000ff", Name: "work", Kind: "internal", Status: "ok"}}); err != nil {
			t.Fatal(err)
		}
		if err := ins.Logs(ctx, []pipeline.LogRow{{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Level: "ERROR",
			Message: "WorkError: failed", LoggerName: "apilens.exception", TraceID: trace, SpanID: id, LogID: uuid.Must(uuid.NewV7())}}); err != nil {
			t.Fatal(err)
		}
		if err := ins.Requests(ctx, []pipeline.RequestRow{{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "GET",
			Path: "/work", StatusCode: 200, TraceID: trace, SpanID: id, Sampled: true}}); err != nil {
			t.Fatal(err)
		}
		if err := conn.Exec(ctx, `INSERT INTO api_perf_issue_events (project_id, app_id, environment, timestamp, detected_at, detector,
			fingerprint_version, fingerprint, trace_id, span_id, calls, total_ms, subject)
			VALUES (?, ?, 'production', ?, ?, 'slow_query', 1, 'f1', ?, ?, 1, 5, 'SELECT work')`, mine.ProjectID, mine.AppID, at, at, trace, id); err != nil {
			t.Fatal(err)
		}
	}
	start := func(at time.Time) string { return "start=" + url.QueryEscape(at.Format(time.RFC3339)) }
	both := []string{readRoot, readChild}
	for name, c := range map[string]struct {
		hint    string
		want    []string
		limited bool
	}{
		"no hint":              {"", both, false},
		"near the start":       {start(early), both[:1], true},
		"near the end":         {start(late), both[1:], true},
		"near neither, so all": {start(early.Add(-7 * 24 * time.Hour)), both, false},
	} {
		n := len(c.want)
		base := "/api/v1/traces/" + trace
		var s summaryRead
		if code := get(mine.ReadKey, base+"/summary?"+c.hint, &s); code != 200 || s.Spans != uint64(n) || s.Logs != uint64(n) || len(s.Requests) != n ||
			len(s.PerformanceIssues) != n || s.RangeLimited != c.limited {
			t.Errorf("%s: summary = %d %+v, want %d of each, limited %v", name, code, s, n, c.limited)
		}
		var l lightRead
		if code := get(mine.ReadKey, base+"/spans?"+c.hint, &l); code != 200 || !slices.Equal(l.raised(), c.want) || len(l.Spans) != n || len(l.Logs) != n ||
			l.RangeLimited != c.limited {
			t.Errorf("%s: light = %d %+v, want %v, limited %v", name, code, l, c.want, c.limited)
		}
		for _, q := range []string{"work", "workerror"} { // the span's name, its exception log
			var f findRead
			if code := get(mine.ReadKey, base+"/search?q="+q+"&"+c.hint, &f); code != 200 || !slices.Equal(f.SpanIDs, c.want) || f.Total != uint64(n) || f.RangeLimited != c.limited {
				t.Errorf("%s: search %s = %d %+v, want %v, limited %v", name, q, code, f, c.want, c.limited)
			}
		}
		// One span is found wherever it is.
		for _, id := range both {
			if code := get(mine.ReadKey, base+"/spans/"+id+"?"+c.hint, nil); code != 200 {
				t.Errorf("%s: span %s = %d", name, id, code)
			}
		}
	}
}

// TestTraceReadsWithoutFindings checks that a summary is answered when only
// its performance findings cannot be read.
func TestTraceReadsWithoutFindings(t *testing.T) {
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	const trace = "d0000000000000000000000000000001"
	if err := pipeline.ClickHouseInserters(conn).Spans(ctx, []pipeline.SpanRow{{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production",
		Timestamp: time.Now().UTC().Add(-time.Minute), TraceID: trace, SpanID: readRoot, Name: "work", Kind: "internal", Status: "ok"}}); err != nil {
		t.Fatal(err)
	}
	if err := conn.Exec(ctx, "DROP TABLE api_perf_issue_events"); err != nil {
		t.Fatal(err)
	}
	var s summaryRead
	if code := get(mine.ReadKey, "/api/v1/traces/"+trace+"/summary", &s); code != http.StatusOK || s.Spans != 1 || s.PerformanceIssues == nil || len(s.PerformanceIssues) != 0 {
		t.Errorf("summary = %d %+v, want it without findings", code, s)
	}
}

// TestTraceReadsLimits checks what is cut and what is still counted in a
// trace over the limits, and a trace exactly at them.
func TestTraceReadsLimits(t *testing.T) {
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)
	const over, full = "b0000000000000000000000000000001", "b0000000000000000000000000000002"
	// Ids fall as time goes on, so an order by id shows.
	id := func(i int) string { return fmt.Sprintf("%016x", 20000-i) }
	spans := make([]pipeline.SpanRow, 12000)
	for i := range spans {
		spans[i] = pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Millisecond),
			TraceID: over, SpanID: id(i), Name: "work", Kind: "internal", Status: "ok"}
	}
	logs := make([]pipeline.LogRow, 2001)
	for i := range logs {
		logs[i] = pipeline.LogRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Millisecond),
			Level: "INFO", Message: fmt.Sprintf("step %d", i), TraceID: over}
	}
	// The last log is an exception past the limit; it still marks its span.
	logs[2000].LoggerName, logs[2000].SpanID, logs[2000].Message = "apilens.exception", id(7), "LateError: past the limit"
	if err := ins.Spans(ctx, spans); err != nil {
		t.Fatal(err)
	}
	if err := ins.Logs(ctx, logs); err != nil {
		t.Fatal(err)
	}
	for i := range spans[:10000] {
		spans[i].TraceID = full
	}
	if err := ins.Spans(ctx, spans[:10000]); err != nil {
		t.Fatal(err)
	}

	var l lightRead
	if code := get(mine.ReadKey, "/api/v1/traces/"+over+"/spans", &l); code != 200 || len(l.Spans) != 10000 || len(l.Logs) != 2000 || !l.SpansTruncated || !l.LogsTruncated {
		t.Fatalf("light = %d, %d spans %v, %d logs %v", code, len(l.Spans), l.SpansTruncated, len(l.Logs), l.LogsTruncated)
	}
	if l.Logs[0].Message != "step 0" || l.Logs[1999].Message != "step 1999" {
		t.Errorf("logs run from %q to %q, want the oldest", l.Logs[0].Message, l.Logs[1999].Message)
	}
	if l.Spans[0].SpanID != id(0) || l.Spans[9999].SpanID != id(9999) || !slices.Equal(l.raised(), []string{id(7)}) {
		t.Errorf("first %s, last %s, raised %v", l.Spans[0].SpanID, l.Spans[9999].SpanID, l.raised())
	}
	var s summaryRead
	if code := get(mine.ReadKey, "/api/v1/traces/"+over+"/summary", &s); code != 200 || s.Spans != 12000 || s.Logs != 2001 {
		t.Errorf("summary = %d, %d spans, %d logs", code, s.Spans, s.Logs)
	}
	var f findRead
	if code := get(mine.ReadKey, "/api/v1/traces/"+over+"/search?q=work", &f); code != 200 || len(f.SpanIDs) != 1000 || f.Total != 12000 || f.SpanIDs[0] != id(0) || f.SpanIDs[999] != id(999) {
		t.Errorf("search = %d, %d ids of %d", code, len(f.SpanIDs), f.Total)
	}
	l = lightRead{}
	if code := get(mine.ReadKey, "/api/v1/traces/"+full+"/spans", &l); code != 200 || len(l.Spans) != 10000 || l.SpansTruncated || l.LogsTruncated {
		t.Errorf("full = %d, %d spans, truncated %v", code, len(l.Spans), l.SpansTruncated)
	}
}

// insertMeasuredTrace stores a trace of n spans with a request and 2,000 logs
// that carry a 4 KB payload each, and returns its spans.
func insertMeasuredTrace(ctx context.Context, t *testing.T, conn driver.Conn, mine bootstrap.Result, trace string, n int, at time.Time) []pipeline.SpanRow {
	t.Helper()
	ins := pipeline.ClickHouseInserters(conn)
	spans := make([]pipeline.SpanRow, n)
	for i, sp := range longTrace(trace, n, at) {
		spans[i] = pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Millisecond),
			TraceID: trace, SpanID: sp.SpanID, ParentSpanID: sp.ParentSpanID, Name: sp.Name, Kind: sp.Kind, ServiceName: sp.ServiceName,
			DurationMs: sp.DurationMs, Status: sp.Status, Attributes: sp.Attributes, RootMethod: sp.RootMethod, RootPath: sp.RootPath, Attribution: sp.Attribution}
	}
	logs := make([]pipeline.LogRow, 2000)
	for i := range logs {
		logs[i] = pipeline.LogRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Millisecond), Level: "INFO",
			Message: strings.Repeat("a line of a log ", 20), LoggerName: "app", TraceID: trace, SpanID: spans[i%n].SpanID, LogID: uuid.Must(uuid.NewV7()),
			Payload: strings.Repeat("payload ", 500)}
	}
	if err := ins.Spans(ctx, spans); err != nil {
		t.Fatal(err)
	}
	if err := ins.Logs(ctx, logs); err != nil {
		t.Fatal(err)
	}
	if err := ins.Requests(ctx, []pipeline.RequestRow{{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "GET",
		Path: "/reports/{id}", StatusCode: 200, ResponseTimeMs: float64(n), TraceID: trace, SpanID: spans[0].SpanID, Sampled: true}}); err != nil {
		t.Fatal(err)
	}
	return spans
}

// TestTraceReadsLightSize checks that the largest light trace stays within
// 5 MB (ADR 0028).
func TestTraceReadsLightSize(t *testing.T) {
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	const trace = "c0000000000000000000000000010000"
	insertMeasuredTrace(ctx, t, conn, mine, trace, 10000, time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond))
	var body json.RawMessage
	if code := get(mine.ReadKey, "/api/v1/traces/"+trace+"/spans", &body); code != http.StatusOK || len(body) > 5<<20 {
		t.Errorf("light trace = %d, %d bytes, want at most 5 MB", code, len(body))
	}
}

// measuredReads is how many times in a row each measured read is asked, so
// that its p99 is one of them (nearest rank).
const measuredReads = 100

// measureRead asks target measuredReads times in a row and logs the size of
// its answer, and its median, p99 (nearest rank) and slowest time. The first
// read is the cold one.
func measureRead(t *testing.T, get func(key, path string, out any) int, key, label, target string) {
	t.Helper()
	var body json.RawMessage
	took := make([]time.Duration, measuredReads)
	for i := range took {
		began := time.Now()
		if code := get(key, target, &body); code != http.StatusOK {
			t.Fatalf("%s = %d", target, code)
		}
		took[i] = time.Since(began)
	}
	slices.Sort(took)
	p99 := took[(measuredReads*99+99)/100-1]
	t.Logf("%-52s %8.1f KB  median %6s  p99 %6s  slowest %6s  (%d reads)", label, float64(len(body))/1024,
		took[measuredReads/2].Round(time.Millisecond), p99.Round(time.Millisecond), took[measuredReads-1].Round(time.Millisecond), measuredReads)
}

// TestTraceReadsMeasurements logs how large and how fast each read is for
// traces of 500, 2,000 and 10,000 spans in a project with a million other
// requests and logs, and the Explorer's and Dependencies' reads over 24 hours
// holding 100,000 traces of 10 spans each. The recorded results are in ADR
// 0028; take new ones without the race detector. It is slow and checks no
// time, which depends on the machine, so it only runs with APILENS_BENCH=1.
func TestTraceReadsMeasurements(t *testing.T) {
	if os.Getenv("APILENS_BENCH") == "" {
		t.Skip("set APILENS_BENCH=1 to measure the trace reads")
	}
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	const others = 1_000_000
	for _, q := range []string{
		`INSERT INTO api_requests (project_id, app_id, environment, timestamp, method, path, status_code, response_time_ms, trace_id, span_id)
			SELECT ?, ?, 'production', now64(3) - toIntervalSecond(intDiv(number * 2592, 1000)), 'GET', concat('/orders/', toString(number % 50)), 200, 12,
			lower(hex(sipHash128(number, 'r'))), lower(hex(sipHash64(number, 'r'))) FROM numbers(?)`,
		`INSERT INTO api_logs (project_id, app_id, environment, timestamp, level, message, logger_name, trace_id, span_id, attributes, log_id)
			SELECT ?, ?, 'production', now64(3) - toIntervalSecond(intDiv(number * 2592, 1000)), 'INFO', concat('handled order ', toString(number)), 'app',
			lower(hex(sipHash128(number, 'l'))), lower(hex(sipHash64(number, 'l'))), map('order.id', toString(number)), generateUUIDv4() FROM numbers(?)`,
	} {
		if err := conn.Exec(ctx, q, mine.ProjectID, mine.AppID, others); err != nil {
			t.Fatal(err)
		}
	}
	for _, table := range []string{"api_requests", "api_logs"} {
		var rows, days uint64
		if err := conn.QueryRow(ctx, "SELECT count(), uniqExact(toDate(timestamp)) FROM "+table).Scan(&rows, &days); err != nil || rows != others || days < 30 {
			t.Fatalf("%s has %d rows over %d days (%v), want a million over 30", table, rows, days, err)
		}
	}
	// 100,000 traces of a root and 9 calls within the last day (one every
	// 864 ms), each with its request and that request's dependency summary.
	const traces, perTrace = 100_000, 10
	for _, q := range []string{
		`INSERT INTO api_spans (project_id, app_id, environment, timestamp, trace_id, span_id, parent_span_id, name, kind, service_name,
			duration_ms, status, status_code, root_method, root_path, attribution, dep_kind, dep_system, dep_target, dep_operation)
			SELECT ?, ?, 'production', now64(3) - toIntervalMillisecond(intDiv(number, 10) * 864) + toIntervalMillisecond(number % 10),
			lower(hex(sipHash128(intDiv(number, 10), 'x'))), lower(hex(sipHash64(number, 'x'))),
			if(number % 10 = 0, '', lower(hex(sipHash64(intDiv(number, 10) * 10, 'x')))),
			multiIf(number % 10 = 0, concat('GET /orders/', toString(intDiv(number, 10) % 20)), number % 2 = 1, 'SELECT orders', 'GET api.stripe.com'),
			multiIf(number % 10 = 0, 'server', number % 2 = 1, 'db', 'http'), 'storefront',
			if(number % 10 = 0, 50 + intDiv(number, 10) % 400, number % 10),
			if(number % 10 = 0 AND intDiv(number, 10) % 50 = 0, 'error', 'ok'),
			if(number % 10 = 0, if(intDiv(number, 10) % 50 = 0, 500, 200), 0),
			'GET', concat('/orders/', toString(intDiv(number, 10) % 20)), 'request',
			multiIf(number % 10 = 0, '', number % 2 = 1, 'db', 'http'), multiIf(number % 10 = 0, '', number % 2 = 1, 'postgresql', 'http'),
			multiIf(number % 10 = 0, '', number % 2 = 1, 'shop', 'api.stripe.com'), multiIf(number % 10 = 0, '', number % 2 = 1, 'SELECT', 'GET')
			FROM numbers(?)`,
		`INSERT INTO api_requests (project_id, app_id, environment, timestamp, method, path, status_code, response_time_ms, trace_id, span_id, sampled,
			dep_kinds, dep_systems, dep_targets, dep_operations, dep_calls, dep_total_ms, dep_max_ms, dep_errors)
			SELECT ?, ?, 'production', now64(3) - toIntervalMillisecond(number * 864), 'GET', concat('/orders/', toString(number % 20)),
			if(number % 50 = 0, 500, 200), 50 + number % 400, lower(hex(sipHash128(number, 'x'))), lower(hex(sipHash64(number * 10, 'x'))), 1,
			['db', 'http'], ['postgresql', 'http'], ['shop', 'api.stripe.com'], ['SELECT', 'GET'],
			CAST([5, 4], 'Array(UInt32)'), CAST([15, 20], 'Array(Float64)'), CAST([5, 8], 'Array(Float64)'), CAST([0, if(number % 50 = 0, 1, 0)], 'Array(UInt32)')
			FROM numbers(?)`,
	} {
		n := traces
		if strings.Contains(q, "api_spans") {
			n = traces * perTrace
		}
		if err := conn.Exec(ctx, q, mine.ProjectID, mine.AppID, n); err != nil {
			t.Fatal(err)
		}
	}
	var list struct {
		Traces []struct {
			TraceID string `json:"trace_id"`
		} `json:"traces"`
	}
	if code := get(mine.ReadKey, "/api/v1/traces?range=24h&limit=50", &list); code != http.StatusOK || len(list.Traces) != 50 {
		t.Fatalf("a page of the list = %d, %d traces", code, len(list.Traces))
	}
	shapes := "/api/v1/traces/shapes?range=24h"
	for _, tr := range list.Traces {
		shapes += "&trace_id=" + tr.TraceID
	}
	t.Logf("Explorer and Dependencies over 24 hours: %d traces of %d spans, %d requests with dependency summaries", traces, perTrace, traces)
	for _, r := range []struct{ label, target string }{
		{"Explorer /traces", "/api/v1/traces?range=24h&limit=50"},
		{"Explorer /traces/timeline", "/api/v1/traces/timeline?range=24h"},
		{"Explorer /traces/shapes (50 ids)", shapes},
		{"Explorer /traces/facets field=status", "/api/v1/traces/facets?range=24h&field=status"},
		{"Explorer /traces/facets field=kind", "/api/v1/traces/facets?range=24h&field=kind"},
		{"Explorer /traces/facets field=app", "/api/v1/traces/facets?range=24h&field=app"},
		{"Explorer /spans", "/api/v1/spans?range=24h&limit=50"},
		{"Explorer /spans/timeline", "/api/v1/spans/timeline?range=24h"},
		{"Dependencies /dependencies", "/api/v1/dependencies?range=24h"},
		{"Dependencies /dependencies/timeseries", "/api/v1/dependencies/timeseries?range=24h&kind=db&system=postgresql&target=shop&has_target=true&operation=SELECT"},
	} {
		measureRead(t, get, mine.ReadKey, r.label, r.target)
	}

	at := time.Now().UTC().Add(-3 * 24 * time.Hour).Truncate(time.Millisecond)
	for n, trace := range map[int]string{500: "c0000000000000000000000000000500", 2000: "c0000000000000000000000000002000", 10000: "c0000000000000000000000000010000"} {
		spans := insertMeasuredTrace(ctx, t, conn, mine, trace, n, at)
		for _, part := range []string{"", "/summary", "/spans", "/spans/" + spans[n/2].SpanID, "/search?q=report_rows"} {
			for _, hinted := range []bool{false, true} {
				if part == "" && hinted {
					continue // the whole trace takes no hint
				}
				target := "/api/v1/traces/" + trace + part
				if hinted {
					sep := "?"
					if strings.Contains(part, "?") {
						sep = "&"
					}
					target += sep + "start=" + url.QueryEscape(at.Format(time.RFC3339))
				}
				name := part
				if name == "" {
					name = "(whole trace, for comparison)"
				}
				measureRead(t, get, mine.ReadKey, fmt.Sprintf("%5d spans  %-28s hint %v", n, name, hinted), target)
			}
		}
	}
}
