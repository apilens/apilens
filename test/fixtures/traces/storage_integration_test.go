//go:build integration

// Package traces_test measures what the dependency summary and the span
// attribution columns cost on disk (ADR 0012, "Storage"). It is a
// measurement, not a gate: it loads the fixture traces of this directory
// through the real ingest handlers and sink into ClickHouse and logs the
// bytes of the new columns.
//
//	go test -tags=integration -count=1 -v -run TestDependencyStorage ./test/fixtures/traces/
package traces_test

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/testutil"
)

var storageProject = uuid.MustParse("5a3f1c2e-0000-4000-8000-000000000001")

type anyKey struct{}

func (anyKey) Verify(context.Context, string) (apikeys.Principal, error) {
	return apikeys.Principal{KeyID: uuid.New(), ProjectID: storageProject, ProjectSlug: "storage", Scopes: []string{"ingest"}}, nil
}

type anyApp struct{}

func (anyApp) ResolveFor(_ context.Context, project uuid.UUID, _ catalog.Caller, idents []string) (catalog.Result, error) {
	res := catalog.Result{Apps: map[string]uuid.UUID{}, Rejected: map[string]catalog.Rejection{}}
	for _, id := range idents {
		res.Apps[id] = uuid.NewSHA1(project, []byte(id))
	}
	return res, nil
}

type record = map[string]any

type fixture struct {
	Requests []record `json:"requests"`
	Spans    []record `json:"spans"`
}

// fixtureEpoch is just before the first timestamp of the fixtures.
var fixtureEpoch = time.Date(2026, 10, 22, 11, 59, 0, 0, time.UTC)

func shift(v any, by time.Duration) string {
	at, err := time.Parse(time.RFC3339Nano, v.(string))
	if err != nil {
		panic(err)
	}
	return at.Add(by).UTC().Format("2006-01-02T15:04:05.000000Z07:00")
}

func ms(f float64) float64 { return math.Round(f*1000) / 1000 }

// loader posts records to the ingest handlers in batches.
type loader struct {
	t       *testing.T
	h       http.Handler
	pending map[string][]record
	sent    map[string]int
}

func (l *loader) add(field string, rec record) {
	l.pending[field] = append(l.pending[field], rec)
	if len(l.pending[field]) == 1000 {
		l.flush(field)
	}
}

func (l *loader) flush(field string) {
	recs := l.pending[field]
	if len(recs) == 0 {
		return
	}
	l.pending[field] = nil
	body, err := json.Marshal(map[string][]record{field: recs})
	if err != nil {
		l.t.Fatal(err)
	}
	path := map[string]string{"requests": "/v1/requests", "spans": "/v1/traces"}[field]
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-API-Key", "storage")
	rec := httptest.NewRecorder()
	l.h.ServeHTTP(rec, req)
	var got struct {
		Accepted int `json:"accepted"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	if rec.Code != http.StatusOK || got.Accepted != len(recs) {
		l.t.Fatalf("POST %s = %d, accepted %d of %d: %.300s", path, rec.Code, got.Accepted, len(recs), rec.Body)
	}
	l.sent[field] += len(recs)
}

func TestDependencyStorage(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	sink := pipeline.NewDirectSink(config.SinkConfig{
		Ack: "flush", BatchSize: 10000, FlushInterval: 50 * time.Millisecond, QueueSize: 64,
		InsertTimeout: 60 * time.Second, RetryWindow: time.Second,
	}, pipeline.ClickHouseInserters(conn), logger, pipeline.NewMetrics(nil))
	runCtx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { _ = sink.Run(runCtx); close(done) }()
	defer func() { stop(); <-done }()

	edge := ingest.New(anyKey{}, anyApp{}, sink, config.IngestConfig{MaxBodyBytes: 64 << 20, MaxRecordsPerRequest: 1000}, logger, nil)
	mux := http.NewServeMux()
	edge.Register(mux)

	// The fixture traces, in file order.
	paths, err := filepath.Glob("*.json")
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(paths)
	var fixtures []fixture
	var capDeps []any // the 50-group summary of the cross-SDK fixture
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if path == "deps_request_fixture.json" {
			var f struct {
				Cases []struct {
					Deps []any `json:"deps"`
				} `json:"cases"`
			}
			if err := json.Unmarshal(raw, &f); err != nil {
				t.Fatal(err)
			}
			for _, c := range f.Cases {
				if len(c.Deps) == 50 {
					capDeps = c.Deps
				}
			}
			continue
		}
		var f fixture
		if err := json.Unmarshal(raw, &f); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		fixtures = append(fixtures, f)
	}
	if len(fixtures) != 6 || capDeps == nil {
		t.Fatalf("%d fixtures, cap case found: %v", len(fixtures), capDeps != nil)
	}

	// jitterDeps scales every group's time by its own factor, as two requests
	// to one endpoint never spend the same time in a dependency.
	jitterDeps := func(rng *rand.Rand, deps []any) []any {
		out := make([]any, len(deps))
		for i, d := range deps {
			g := record{}
			for k, v := range d.(record) {
				g[k] = v
			}
			f := 0.5 + rng.Float64()
			g["total_ms"] = ms(g["total_ms"].(float64) * f)
			g["max_ms"] = math.Min(ms(g["max_ms"].(float64)*f), g["total_ms"].(float64))
			out[i] = g
		}
		return out
	}
	clone := func(in record) record {
		out := make(record, len(in))
		for k, v := range in {
			out[k] = v
		}
		return out
	}

	type load struct {
		name   string
		rounds int
		// build adds one round's records; by is the round's time shift.
		build func(l *loader, rng *rand.Rand, round int, by time.Duration)
	}
	fixtureRound := func(jitter, deps bool) func(*loader, *rand.Rand, int, time.Duration) {
		return func(l *loader, rng *rand.Rand, round int, by time.Duration) {
			for n, f := range fixtures {
				trace := fmt.Sprintf("%016x%016x", uint64(n+1), uint64(round+1))
				for _, r := range f.Requests {
					r = clone(r)
					r["trace_id"], r["timestamp"] = trace, shift(r["timestamp"], by)
					if d, ok := r["deps"].([]any); ok && jitter {
						r["deps"] = jitterDeps(rng, d)
						r["response_time_ms"] = ms(r["response_time_ms"].(float64) * (0.5 + rng.Float64()))
					}
					if !deps {
						delete(r, "deps")
					}
					l.add("requests", r)
				}
				for _, s := range f.Spans {
					s = clone(s)
					s["trace_id"], s["timestamp"] = trace, shift(s["timestamp"], by)
					delete(s, "events") // their timestamps are not shifted; events are not measured
					if jitter {
						s["duration_ms"] = ms(s["duration_ms"].(float64) * (0.5 + rng.Float64()))
					}
					l.add("spans", s)
				}
			}
		}
	}
	const rounds = 10000
	loads := []load{
		{"fixtures without deps[] (baseline)", rounds, fixtureRound(true, false)},
		{"fixtures, identical every round", rounds, fixtureRound(false, true)},
		{"fixtures, times varied per request", rounds, fixtureRound(true, true)},
		{"50 groups per request (the cap), times varied", 20000, func(l *loader, rng *rand.Rand, round int, by time.Duration) {
			r := clone(fixtures[0].Requests[0])
			r["trace_id"], r["timestamp"] = fmt.Sprintf("%016x%016x", uint64(99), uint64(round+1)), shift(r["timestamp"], by)
			r["deps"] = jitterDeps(rng, capDeps)
			l.add("requests", r)
		}},
	}

	requestCols := []string{"dep_kinds", "dep_systems", "dep_targets", "dep_operations", "dep_calls", "dep_total_ms", "dep_max_ms", "dep_errors"}
	spanCols := []string{"root_method", "root_path", "consumer_id", "consumer_group", "attribution", "dep_kind", "dep_system", "dep_target", "dep_operation"}
	measure := func(table string, cols []string) {
		if err := conn.Exec(ctx, "OPTIMIZE TABLE "+table+" FINAL"); err != nil {
			t.Fatal(err)
		}
		var rows uint64
		if err := conn.QueryRow(ctx, "SELECT count() FROM "+table).Scan(&rows); err != nil {
			t.Fatal(err)
		}
		if rows == 0 {
			return
		}
		var groups uint64
		if table == "api_requests" {
			if err := conn.QueryRow(ctx, "SELECT sum(length(dep_calls)) FROM api_requests").Scan(&groups); err != nil {
				t.Fatal(err)
			}
		}
		var allC, allU uint64
		if err := conn.QueryRow(ctx, `SELECT sum(data_compressed_bytes), sum(data_uncompressed_bytes) FROM system.columns
			WHERE database = currentDatabase() AND table = ?`, table).Scan(&allC, &allU); err != nil {
			t.Fatal(err)
		}
		res, err := conn.Query(ctx, `SELECT name, data_compressed_bytes, data_uncompressed_bytes FROM system.columns
			WHERE database = currentDatabase() AND table = ? AND name IN ? ORDER BY name`, table, cols)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Close() }()
		var sumC, sumU uint64
		for res.Next() {
			var name string
			var c, u uint64
			if err := res.Scan(&name, &c, &u); err != nil {
				t.Fatal(err)
			}
			sumC, sumU = sumC+c, sumU+u
			t.Logf("    %-16s %10d compressed %11d uncompressed", name, c, u)
		}
		per := func(b uint64) float64 { return float64(b) / float64(rows) }
		what := table
		if table == "api_requests" {
			what = fmt.Sprintf("%s (%d dependency groups)", table, groups)
		}
		t.Logf("  %s: %d rows; new columns %d compressed (%.2f B/row), %d uncompressed (%.2f B/row); whole table %d compressed (%.2f B/row), %d uncompressed (%.2f B/row)",
			what, rows, sumC, per(sumC), sumU, per(sumU), allC, per(allC), allU, per(allU))
	}

	for _, ld := range loads {
		for _, table := range []string{"api_requests", "api_spans"} {
			if err := conn.Exec(ctx, "TRUNCATE TABLE "+table); err != nil {
				t.Fatal(err)
			}
		}
		rng := rand.New(rand.NewSource(12)) //nolint:gosec // a repeatable load, not a secret
		l := &loader{t: t, h: mux, pending: map[string][]record{}, sent: map[string]int{}}
		start := time.Now().UTC().Add(-50 * time.Minute)
		for round := 0; round < ld.rounds; round++ {
			// 40 minutes of traffic, ending ten minutes ago.
			at := start.Add(time.Duration(float64(40*time.Minute) * float64(round) / float64(ld.rounds)))
			ld.build(l, rng, round, at.Sub(fixtureEpoch))
		}
		l.flush("requests")
		l.flush("spans")
		t.Logf("%s: sent %d requests, %d spans", ld.name, l.sent["requests"], l.sent["spans"])
		measure("api_requests", requestCols)
		measure("api_spans", spanCols)
	}
}
