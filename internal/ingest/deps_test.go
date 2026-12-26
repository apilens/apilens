package ingest

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// The golden table is the contract of dependency identity (ADR 0012).
func TestDependencyIdentityGolden(t *testing.T) {
	raw, err := os.ReadFile("testdata/deps_golden.json")
	if err != nil {
		t.Fatal(err)
	}
	var golden struct {
		Groups []struct {
			In  [4]string `json:"in"`
			Out [4]string `json:"out"`
		} `json:"groups"`
		Spans []struct {
			Kind  string            `json:"kind"`
			Name  string            `json:"name"`
			Attrs map[string]string `json:"attrs"`
			Out   [4]string         `json:"out"`
		} `json:"spans"`
	}
	if err := json.Unmarshal(raw, &golden); err != nil {
		t.Fatal(err)
	}
	if len(golden.Groups) == 0 || len(golden.Spans) == 0 {
		t.Fatal("empty golden table")
	}
	for _, g := range golden.Groups {
		deps, _ := normalizeDeps([]depRecord{{Kind: g.In[0], System: g.In[1], Target: g.In[2], Operation: g.In[3], Calls: 1}})
		if len(deps) != 1 {
			t.Fatalf("%q: %d groups", g.In, len(deps))
		}
		if got := [4]string{deps[0].Kind, deps[0].System, deps[0].Target, deps[0].Operation}; got != g.Out {
			t.Errorf("group %q = %q, want %q", g.In, got, g.Out)
		}
	}
	for _, s := range golden.Spans {
		k, sys, tgt, op := spanDependency(s.Kind, s.Attrs, s.Name)
		if got := [4]string{k, sys, tgt, op}; got != s.Out {
			t.Errorf("span %s %q %v = %q, want %q", s.Kind, s.Name, s.Attrs, got, s.Out)
		}
	}
}

func TestNormalizeDepsMergesAndClamps(t *testing.T) {
	deps, folded := normalizeDeps([]depRecord{
		{Kind: "db", System: "postgres", Target: "shop", Operation: "select", Calls: 3, TotalMs: 30, MaxMs: 20, Errors: 1},
		{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: 2, TotalMs: 10, MaxMs: 9},
		{Kind: "http", Target: "https://api.example.com/x", Operation: "GET", Calls: 1, TotalMs: 5, MaxMs: 50, Errors: 9},
		{Kind: "db", System: "mysql", Calls: 0, TotalMs: 99},                       // no calls: dropped
		{Kind: "db", System: "mysql", Calls: -4, TotalMs: 99},                      // dropped
		{Kind: "cache", System: "redis", Calls: 1, TotalMs: math.NaN(), MaxMs: -1}, // times zeroed
		{Kind: "queue", System: "kafka", Calls: math.MaxInt64, TotalMs: math.Inf(1)},
	})
	if folded {
		t.Fatal("folded")
	}
	want := []pipeline.Dependency{
		{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: 5, TotalMs: 40, MaxMs: 20, Errors: 1},
		{Kind: "http", System: "http", Target: "api.example.com", Operation: "GET", Calls: 1, TotalMs: 5, MaxMs: 5, Errors: 1},
		{Kind: "cache", System: "redis", Calls: 1},
		{Kind: "queue", System: "kafka", Calls: math.MaxUint32},
	}
	if !reflect.DeepEqual(deps, want) {
		t.Fatalf("deps = %+v\nwant   %+v", deps, want)
	}
	if deps, folded := normalizeDeps(nil); deps != nil || folded {
		t.Fatalf("empty = %v, %v", deps, folded)
	}
}

// More groups than the cap are folded, never dropped: per-kind calls and
// time stay exact.
func TestNormalizeDepsFoldsPastCap(t *testing.T) {
	var recs []depRecord
	var dbCalls, httpCalls uint32
	var dbMs, httpMs float64
	for i := range 120 {
		rec := depRecord{Kind: "db", System: "postgresql", Target: fmt.Sprintf("tenant_%03d", i), Operation: "SELECT", Calls: int64(i + 1), TotalMs: float64(i + 1), MaxMs: 1, Errors: 1}
		if i%3 == 0 {
			rec.Kind, rec.Target = "http", fmt.Sprintf("svc-%03d.internal", i)
			httpCalls, httpMs = httpCalls+uint32(rec.Calls), httpMs+rec.TotalMs
		} else {
			dbCalls, dbMs = dbCalls+uint32(rec.Calls), dbMs+rec.TotalMs
		}
		recs = append(recs, rec)
	}
	deps, folded := normalizeDeps(recs)
	if !folded || len(deps) != depFoldKeep+2 || len(deps) > maxDepGroups {
		t.Fatalf("folded = %v, %d groups", folded, len(deps))
	}
	got := map[string]pipeline.Dependency{}
	others := 0
	for _, d := range deps {
		g := got[d.Kind]
		g.Calls, g.TotalMs, g.Errors = g.Calls+d.Calls, g.TotalMs+d.TotalMs, g.Errors+d.Errors
		got[d.Kind] = g
		if d.System == "other" {
			others++
			if d.Target != "" || d.Operation != "" {
				t.Errorf("folded group keeps identity: %+v", d)
			}
		}
	}
	if others != 2 {
		t.Fatalf("%d folded groups, want one per kind", others)
	}
	if got["db"].Calls != dbCalls || got["db"].TotalMs != dbMs || got["http"].Calls != httpCalls || got["http"].TotalMs != httpMs {
		t.Fatalf("totals changed: %+v, want db %d/%v http %d/%v", got, dbCalls, dbMs, httpCalls, httpMs)
	}
	if got["db"].Errors+got["http"].Errors != 120 {
		t.Fatalf("errors = %d", got["db"].Errors+got["http"].Errors)
	}
	// The largest group survives under its own name.
	if deps[0].Target != "tenant_119" {
		t.Fatalf("largest = %+v", deps[0])
	}
}

func TestSpanAttribution(t *testing.T) {
	for in, want := range map[string]string{"request": "request", " JOB ": "job", "": "", "cron": ""} {
		if got := spanAttribution(in); got != want {
			t.Errorf("spanAttribution(%q) = %q, want %q", in, got, want)
		}
	}
}

// deps[] on a request record becomes the row's dependency summary, also for
// a request whose detail was sampled out; older SDKs send none.
func TestRequestsDependencySummary(t *testing.T) {
	sink := &fakeSink{}
	body := strings.Replace(validRequest, `"release":"v1.2.3"`, `"release":"v1.2.3","sampled":false,"deps":[
	  {"kind":"db","system":"postgres","target":"shop","operation":"select","calls":3,"total_ms":30,"max_ms":20,"errors":1},
	  {"kind":"http","target":"https://api.stripe.com/v1/charges","operation":"post","calls":1,"total_ms":80,"max_ms":80},
	  {"kind":"db","system":"postgresql","target":"shop","operation":"SELECT","calls":1,"total_ms":5,"max_ms":5}]`, 1)
	if rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/requests", body, nil); rec.Code != http.StatusOK {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	want := []pipeline.Dependency{
		{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: 4, TotalMs: 35, MaxMs: 20, Errors: 1},
		{Kind: "http", System: "http", Target: "api.stripe.com", Operation: "POST", Calls: 1, TotalMs: 80, MaxMs: 80},
	}
	if got := sink.requests[0]; got.Sampled || !reflect.DeepEqual(got.Deps, want) {
		t.Fatalf("sampled = %v, deps = %+v", got.Sampled, got.Deps)
	}
	sink = &fakeSink{}
	if rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/requests", validRequest, nil); rec.Code != http.StatusOK || sink.requests[0].Deps != nil {
		t.Fatalf("old SDK: %d deps=%+v", rec.Code, sink.requests[0].Deps)
	}
}

// A span says which request it ran in and which dependency it calls.
func TestSpansAttributionAndDependency(t *testing.T) {
	sink := &fakeSink{}
	spans := `{"spans":[{"app_id":"storefront","timestamp":1792670400.5,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736",
	  "span_id":"00f067aa0ba902b7","parent_span_id":"1111111111111111","name":"SELECT ? FROM orders","kind":"db","duration_ms":3,
	  "attributes":{"db.system":"postgres","db.operation":"SELECT","db.statement":"SELECT ? FROM orders"},
	  "root_method":"get","root_path":"/orders/:id","consumer_id":" acme ","consumer_group":"gold","attribution":"request"},
	  {"app_id":"storefront","timestamp":1792670400.5,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736",
	  "span_id":"2222222222222222","name":"GET /orders","kind":"server","duration_ms":9}]}`
	if rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/traces", spans, nil); rec.Code != http.StatusOK {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	s := sink.spans[0]
	if s.RootMethod != "GET" || s.RootPath != "/orders/{id}" || s.ConsumerID != "acme" || s.ConsumerGroup != "gold" || s.Attribution != "request" {
		t.Errorf("attribution: %+v", s)
	}
	if s.DepKind != "db" || s.DepSystem != "postgresql" || s.DepOperation != "SELECT" {
		t.Errorf("dependency: %q %q %q %q", s.DepKind, s.DepSystem, s.DepTarget, s.DepOperation)
	}
	if old := sink.spans[1]; old.DepKind != "" || old.RootPath != "" || old.Attribution != "" {
		t.Errorf("a server span from an older SDK: %+v", old)
	}
}
