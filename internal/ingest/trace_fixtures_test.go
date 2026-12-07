package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

// The fixture traces of test/fixtures/traces (ADR 0012, plan P0.4) are
// bodies of the JSON ingest API. Every one must go through the real handlers
// without a rejected or invalid record, and keep the property it is named
// after once normalised.

const traceFixtureDir = "../../test/fixtures/traces"

// traceFixture is one file: the batches a request's SDK sends, by endpoint.
type traceFixture struct {
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Requests    []json.RawMessage `json:"requests"`  // POST /v1/requests
	Spans       []json.RawMessage `json:"spans"`     // POST /v1/traces
	Logs        []json.RawMessage `json:"logs"`      // POST /v1/logs
	LlmCalls    []json.RawMessage `json:"llm_calls"` // POST /v1/llm-calls
}

// anyApp resolves every app name to its own id, like a key that may create
// apps: the multi-service fixture has two.
type anyApp struct{}

func fixtureAppID(name string) uuid.UUID { return uuid.NewSHA1(testProject, []byte(name)) }

func (anyApp) ResolveFor(_ context.Context, _ uuid.UUID, _ catalog.Caller, idents []string) (catalog.Result, error) {
	res := catalog.Result{Apps: map[string]uuid.UUID{}, Rejected: map[string]catalog.Rejection{}}
	for _, id := range idents {
		res.Apps[id] = fixtureAppID(id)
	}
	return res, nil
}

func loadTraceFixtures(t *testing.T) map[string]traceFixture {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(traceFixtureDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]traceFixture{}
	for _, path := range paths {
		if filepath.Base(path) == "deps_request_fixture.json" {
			continue // not a trace: the cross-SDK summary fixture, tested below
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var f traceFixture
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&f); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if f.Name+".json" != filepath.Base(path) || f.Description == "" {
			t.Fatalf("%s: name %q must be the file name, and a description is required", path, f.Name)
		}
		out[f.Name] = f
	}
	return out
}

// strictRecords fails on a field the wire format does not have: the handlers
// ignore unknown fields, so a typo in a fixture would otherwise pass.
func strictRecords[T any](t *testing.T, fixture, field string, raw []json.RawMessage) {
	t.Helper()
	for i, m := range raw {
		var rec T
		dec := json.NewDecoder(bytes.NewReader(m))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&rec); err != nil {
			t.Errorf("%s: %s[%d]: %v", fixture, field, i, err)
		}
	}
}

// ingestFixture posts a fixture's batches to the edge and returns what
// reached the sink.
func ingestFixture(t *testing.T, f traceFixture) *fakeSink {
	t.Helper()
	strictRecords[requestRecord](t, f.Name, "requests", f.Requests)
	strictRecords[spanRecord](t, f.Name, "spans", f.Spans)
	strictRecords[logRecord](t, f.Name, "logs", f.Logs)
	strictRecords[llmCallRecord](t, f.Name, "llm_calls", f.LlmCalls)

	sink := &fakeSink{}
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, anyApp{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	for _, b := range []struct {
		path, field string
		records     []json.RawMessage
	}{
		{"/v1/requests", "requests", f.Requests},
		{"/v1/traces", "spans", f.Spans},
		{"/v1/logs", "logs", f.Logs},
		{"/v1/llm-calls", "llm_calls", f.LlmCalls},
	} {
		if len(b.records) == 0 {
			continue
		}
		body, err := json.Marshal(map[string][]json.RawMessage{b.field: b.records})
		if err != nil {
			t.Fatal(err)
		}
		rec := post(t, mux, b.path, string(body), nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: POST %s = %d %s", f.Name, b.path, rec.Code, rec.Body)
		}
		var got accepted
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if got.Accepted != len(b.records) || got.Invalid != 0 || len(got.Rejected) != 0 || len(got.Errors) != 0 {
			t.Fatalf("%s: POST %s accepted %d of %d: %s", f.Name, b.path, got.Accepted, len(b.records), rec.Body)
		}
	}
	if len(sink.requests) != len(f.Requests) || len(sink.spans) != len(f.Spans) || len(sink.logs) != len(f.Logs) || len(sink.llmCalls) != len(f.LlmCalls) {
		t.Fatalf("%s: stored %d requests, %d spans, %d logs, %d llm calls", f.Name, len(sink.requests), len(sink.spans), len(sink.logs), len(sink.llmCalls))
	}
	return sink
}

// depTime is the time and calls of a summary's groups of one kind.
func depTime(deps []pipeline.Dependency, kind string) (calls uint32, ms float64) {
	for _, d := range deps {
		if d.Kind == kind {
			calls, ms = calls+d.Calls, ms+d.TotalMs
		}
	}
	return calls, ms
}

func TestTraceFixtures(t *testing.T) {
	fixtures := loadTraceFixtures(t)
	checks := map[string]func(t *testing.T, sink *fakeSink){
		"n_plus_one": func(t *testing.T, sink *fakeSink) {
			r := sink.requests[0]
			want := []pipeline.Dependency{{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: 26, TotalMs: 52, MaxMs: 4.5}}
			if !r.Sampled || !reflect.DeepEqual(r.Deps, want) {
				t.Fatalf("sampled = %v, deps = %+v", r.Sampled, r.Deps)
			}
			queries := 0
			for _, s := range sink.spans {
				if s.DepKind == "db" && s.DepSystem == "postgresql" && s.DepTarget == "shop" && s.DepOperation == "SELECT" {
					queries++
				}
			}
			if queries != 26 {
				t.Fatalf("%d spans name the dependency of the summary, want 26", queries)
			}
		},
		"slow_outbound": func(t *testing.T, sink *fakeSink) {
			r := sink.requests[0]
			calls, ms := depTime(r.Deps, "http")
			if r.Sampled || calls != 1 || ms != 2210.5 || ms < 0.9*r.ResponseTimeMs {
				t.Fatalf("sampled = %v, http = %d calls %v ms of %v", r.Sampled, calls, ms, r.ResponseTimeMs)
			}
			var out *pipeline.SpanRow
			for i, s := range sink.spans {
				if s.DepKind == "http" {
					out = &sink.spans[i]
				}
			}
			if out == nil || out.DepTarget != "api.stripe.com" || out.DepOperation != "POST" || out.DurationMs != 2210.5 {
				t.Fatalf("outbound span: %+v", out)
			}
		},
		"failed_request": func(t *testing.T, sink *fakeSink) {
			r, l := sink.requests[0], sink.logs[0]
			if r.StatusCode != 500 || l.Level != "ERROR" || l.TraceID != r.TraceID || l.Fingerprint == "" || l.Payload == "" {
				t.Fatalf("request %d, log %+v", r.StatusCode, l)
			}
			var errors uint32
			for _, d := range r.Deps {
				errors += d.Errors
			}
			failed := 0
			for _, s := range sink.spans {
				if s.Status == "error" {
					failed++
				}
				if s.Kind == "server" && (len(s.Events) != 1 || s.Events[0].Name != "exception") {
					t.Fatalf("root span events: %+v", s.Events)
				}
			}
			if errors != 1 || failed != 2 {
				t.Fatalf("%d failed calls in the summary, %d failed spans", errors, failed)
			}
		},
		"sampled_out": func(t *testing.T, sink *fakeSink) {
			r := sink.requests[0]
			if r.Sampled || len(r.Deps) != 3 || len(sink.spans) != 0 || len(sink.logs) != 0 {
				t.Fatalf("sampled = %v, deps = %+v, %d spans", r.Sampled, r.Deps, len(sink.spans))
			}
			if calls, ms := depTime(r.Deps, "db"); calls != 3 || ms != 7.125 {
				t.Fatalf("db = %d calls, %v ms", calls, ms)
			}
		},
		"multi_service": func(t *testing.T, sink *fakeSink) {
			front, billing := sink.requests[0], sink.requests[1]
			if front.AppID == billing.AppID || front.TraceID != billing.TraceID {
				t.Fatalf("apps %s %s, traces %s %s", front.AppID, billing.AppID, front.TraceID, billing.TraceID)
			}
			byID := map[string]pipeline.SpanRow{}
			apps := map[uuid.UUID]int{}
			for _, s := range sink.spans {
				if s.TraceID != front.TraceID {
					t.Fatalf("span %s is in another trace", s.SpanID)
				}
				byID[s.SpanID] = s
				apps[s.AppID]++
			}
			if len(apps) != 2 {
				t.Fatalf("spans of %d apps", len(apps))
			}
			// The billing request's root span hangs under the storefront's outbound call.
			root := byID[billing.SpanID]
			parent := byID[root.ParentSpanID]
			if root.AppID != billing.AppID || parent.AppID != front.AppID || parent.DepKind != "http" || parent.DepTarget != "billing.internal:8080" {
				t.Fatalf("root %+v\nparent %+v", root, parent)
			}
			if root.RootPath != "/charges" || parent.RootPath != "/checkout" {
				t.Fatalf("attribution: %q under %q", root.RootPath, parent.RootPath)
			}
			if calls, _ := depTime(billing.Deps, "queue"); calls != 1 {
				t.Fatalf("billing deps: %+v", billing.Deps)
			}
		},
		"llm_call": func(t *testing.T, sink *fakeSink) {
			r, c := sink.requests[0], sink.llmCalls[0]
			if c.TraceID != r.TraceID || c.Provider != "anthropic" || c.Path != r.Path || c.Attribution != "request" {
				t.Fatalf("llm call: %+v", c)
			}
			// The model call is not in the summary: its time is read from the LLM rows.
			if len(r.Deps) != 1 || r.Deps[0].Kind != "db" {
				t.Fatalf("deps = %+v", r.Deps)
			}
			found := false
			for _, s := range sink.spans {
				found = found || s.SpanID == c.SpanID
			}
			if !found {
				t.Fatal("the LLM call has no span in the trace")
			}
		},
	}
	for name := range checks {
		if _, ok := fixtures[name]; !ok {
			t.Errorf("fixture %s.json is missing", name)
		}
	}
	names := make([]string, 0, len(fixtures))
	for name := range fixtures {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			sink := ingestFixture(t, fixtures[name])
			for _, r := range sink.requests {
				if r.TraceID == "" || r.SpanID == "" || r.AppID == uuid.Nil {
					t.Fatalf("request without ids: %+v", r)
				}
			}
			for _, s := range sink.spans {
				if s.Attribution != "request" || s.RootMethod == "" || s.RootPath == "" || s.ConsumerID == "" {
					t.Fatalf("span %s without attribution: %+v", s.SpanID, s)
				}
			}
			if check := checks[name]; check != nil {
				check(t, sink)
			}
		})
	}
}

// The cross-SDK fixture (plan P7.5): the calls of one request and the deps[]
// every SDK sends for them. Ingest counting the same calls one by one must
// reach the same summary, so the fixture cannot drift from the rules here.
func TestDepsRequestFixtureMatchesIngest(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(traceFixtureDir, "deps_request_fixture.json"))
	if err != nil {
		t.Fatal(err)
	}
	type group struct {
		Kind      string  `json:"kind"`
		System    string  `json:"system"`
		Target    string  `json:"target"`
		Operation string  `json:"operation"`
		Calls     uint32  `json:"calls"`
		TotalMs   float64 `json:"total_ms"`
		MaxMs     float64 `json:"max_ms"`
		Errors    uint32  `json:"errors"`
	}
	var fixture struct {
		Cases []struct {
			Name  string `json:"name"`
			Calls []struct {
				Kind       string  `json:"kind"`
				System     string  `json:"system"`
				Target     string  `json:"target"`
				Operation  string  `json:"operation"`
				DurationMs float64 `json:"duration_ms"`
				Error      bool    `json:"error"`
			} `json:"calls"`
			Deps []group `json:"deps"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) < 3 {
		t.Fatalf("%d cases", len(fixture.Cases))
	}
	round := func(f float64) float64 { return math.Round(f*1000) / 1000 }
	sawFold := false
	for _, c := range fixture.Cases {
		recs := make([]depRecord, len(c.Calls))
		for i, call := range c.Calls {
			recs[i] = depRecord{Kind: call.Kind, System: call.System, Target: call.Target, Operation: call.Operation,
				Calls: 1, TotalMs: call.DurationMs, MaxMs: call.DurationMs}
			if call.Error {
				recs[i].Errors = 1
			}
		}
		deps, folded := normalizeDeps(recs)
		got := make([]group, len(deps))
		for i, d := range deps {
			got[i] = group{d.Kind, d.System, d.Target, d.Operation, d.Calls, round(d.TotalMs), round(d.MaxMs), d.Errors}
		}
		if !reflect.DeepEqual(got, c.Deps) {
			t.Errorf("%s:\n got  %+v\n want %+v", c.Name, got, c.Deps)
		}
		if strings.Contains(c.Name, "fold") != folded {
			t.Errorf("%s: folded = %v", c.Name, folded)
		}
		sawFold = sawFold || folded
		// What an SDK sends is already normal: ingest stores it unchanged,
		// apart from a folded HTTP group, whose system ingest reads as "http".
		wire := make([]depRecord, len(c.Deps))
		for i, g := range c.Deps {
			wire[i] = depRecord{g.Kind, g.System, g.Target, g.Operation, int64(g.Calls), g.TotalMs, g.MaxMs, int64(g.Errors)}
		}
		stored, refolded := normalizeDeps(wire)
		if refolded || len(stored) != len(c.Deps) {
			t.Fatalf("%s: the summary is not stable through ingest: %d groups, folded %v", c.Name, len(stored), refolded)
		}
		for i, d := range stored {
			want := c.Deps[i]
			if want.Kind == depHTTP && want.System == depOther {
				want.System = "http"
			}
			if g := (group{d.Kind, d.System, d.Target, d.Operation, d.Calls, d.TotalMs, d.MaxMs, d.Errors}); g != want {
				t.Errorf("%s: stored %+v, sent %+v", c.Name, g, want)
			}
		}
	}
	if !sawFold {
		t.Error("no case exercises the fold")
	}
}
