//go:build integration

package query_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/features/perfissues"
	"github.com/apilens/apilens/internal/features/perfissues/perftest"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
)

type perfSummary struct {
	ID                string   `json:"id"`
	Source            string   `json:"source"`
	Detector          string   `json:"detector"`
	Title             string   `json:"title"`
	Culprit           string   `json:"culprit"`
	Status            string   `json:"status"`
	Occurrences       uint64   `json:"occurrences"`
	AffectedConsumers uint64   `json:"affected_consumers"`
	Series            []uint64 `json:"series"`
	Environments      []struct {
		Name             string `json:"name"`
		Occurrences      uint64 `json:"occurrences"`
		RangeOccurrences uint64 `json:"range_occurrences"`
	} `json:"environments"`
}

type perfEvidence struct {
	Timestamp    time.Time `json:"timestamp"`
	Environment  string    `json:"environment"`
	TraceID      string    `json:"trace_id"`
	SpanID       string    `json:"span_id"`
	ParentSpanID string    `json:"parent_span_id"`
	Calls        uint32    `json:"calls"`
	TotalMs      float64   `json:"total_ms"`
	MaxMs        float64   `json:"max_ms"`
	Subject      string    `json:"subject"`
	DepSystem    string    `json:"dep_system"`
	DepTarget    string    `json:"dep_target"`
	RootMethod   string    `json:"root_method"`
	RootPath     string    `json:"root_path"`
	ConsumerID   string    `json:"consumer_id"`
}

type perfFinding struct {
	Detector     string  `json:"detector"`
	IssueID      string  `json:"issue_id"`
	SpanID       string  `json:"span_id"`
	ParentSpanID string  `json:"parent_span_id"`
	Calls        uint32  `json:"calls"`
	TotalMs      float64 `json:"total_ms"`
	Subject      string  `json:"subject"`
}

// TestPerformanceIssues stores traces with an N+1 query, a slow query and a
// repeated outbound call next to an exception, runs the scan job and the
// Issue upkeep, and reads what the Issues list, the Issue detail and the
// trace answer.
func TestPerformanceIssues(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	mine, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "other", ProjectSlug: "bank", AppSlug: "ledger", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC().Truncate(time.Minute)
	inserts := pipeline.ClickHouseInserters(conn)
	trace := func(p bootstrap.Result, n int, ago time.Duration, env, method, path, consumer string) perftest.Trace {
		return perftest.Trace{ProjectID: p.ProjectID, AppID: p.AppID, Environment: env, TraceID: fmt.Sprintf("%032x", n),
			Start: now.Add(-ago), Method: method, Path: path, ConsumerID: consumer}
	}
	// Twelve N+1 traces so the evidence is cut at ten; the newest is trace 1.
	var nPlusOne []perftest.Trace
	for i := 1; i <= 12; i++ {
		env := "production"
		if i == 12 {
			env = "staging"
		}
		tr := trace(mine, i, time.Duration(10+i)*time.Minute, env, "GET", "/reports/orders", fmt.Sprintf("consumer-%d", i%3))
		nPlusOne = append(nPlusOne, tr)
		if err := inserts.Spans(ctx, tr.Queries(10+i, 6)); err != nil {
			t.Fatal(err)
		}
	}
	slow := trace(mine, 20, 20*time.Minute, "production", "GET", "/orders", "alice")
	repeated := trace(mine, 21, 25*time.Minute, "production", "POST", "/checkout", "bob")
	quiet := trace(mine, 22, 25*time.Minute, "production", "GET", "/quiet", "bob")
	foreign := trace(theirs, 30, 20*time.Minute, "production", "GET", "/reports/orders", "mallory")
	// One trace with two findings: an N+1 query and a slow query.
	both := trace(mine, 23, 30*time.Minute, "production", "GET", "/reports/orders", "carol")
	bothSpans := both.Queries(11, 6)
	slowChild := both.SlowQuery(1200)[1]
	slowChild.SpanID = "0000000000003000"
	slowChild.Timestamp = both.Start.Add(500 * time.Millisecond)
	bothSpans = append(bothSpans, slowChild)
	for _, rows := range [][]pipeline.SpanRow{slow.SlowQuery(1500), repeated.Calls(10, 20), quiet.Queries(3, 5), foreign.Queries(12, 6), bothSpans} {
		if err := inserts.Spans(ctx, rows); err != nil {
			t.Fatal(err)
		}
	}
	const message = "KeyError: order 1 not found"
	if err := inserts.Logs(ctx, []pipeline.LogRow{{
		ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: now.Add(-12 * time.Minute), Level: "ERROR", Message: message,
		LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500, ConsumerID: "alice",
		Fingerprint: fingerprint.OfLog(message, "", ""), FingerprintVersion: fingerprint.Version,
	}}); err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q).WithIssues(pool), nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	get := func(key, path string, out any) int {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if out != nil && resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode
	}
	type traceBody struct {
		Spans []struct {
			SpanID string `json:"span_id"`
		} `json:"spans"`
		PerformanceIssues []perfFinding `json:"performance_issues"`
	}
	readTrace := func(key, id string) traceBody {
		t.Helper()
		var out traceBody
		if code := get(key, "/api/v1/traces/"+id, &out); code != http.StatusOK {
			t.Fatalf("trace %s: status %d", id, code)
		}
		if out.PerformanceIssues == nil {
			t.Fatalf("trace %s: performance_issues is null, want a list", id)
		}
		return out
	}

	// Before the scan a trace has no findings.
	if got := readTrace(mine.ReadKey, both.TraceID); len(got.PerformanceIssues) != 0 || len(got.Spans) != 13 {
		t.Fatalf("unscanned trace = %d findings in %d spans, want none in 13", len(got.PerformanceIssues), len(got.Spans))
	}

	scanner := perfissues.New(pool, conn, logger, nil)
	if res, err := scanner.Run(ctx); err != nil || res.Findings != 17 {
		t.Fatalf("scan = %+v, %v, want 17 findings", res, err)
	}
	// Scanned and not yet an Issue: the finding is there without an Issue id.
	if got := readTrace(mine.ReadKey, slow.TraceID).PerformanceIssues; len(got) != 1 || got[0].IssueID != "" || got[0].Detector != perfissues.DetectorSlowQuery {
		t.Fatalf("findings before the upkeep = %+v, want the slow query without an Issue", got)
	}
	// The upkeep reads findings detected up to a minute ago.
	up := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute, Now: func() time.Time { return time.Now().Add(2 * time.Minute) }})
	if err := up.Run(ctx); err != nil {
		t.Fatal(err)
	}

	type list struct {
		Issues []perfSummary `json:"issues"`
	}
	read := func(query string) []perfSummary {
		t.Helper()
		var out list
		if code := get(mine.ReadKey, "/api/v1/issues?"+query, &out); code != http.StatusOK {
			t.Fatalf("list %q: status %d", query, code)
		}
		return out.Issues
	}
	byDetector := func(rows []perfSummary) map[string]perfSummary {
		out := map[string]perfSummary{}
		for _, r := range rows {
			// The route is part of a Fingerprint: the slow query of /orders
			// and the same statement under /reports/orders are two Issues.
			if r.Detector == perfissues.DetectorSlowQuery && r.Culprit != "GET /orders" {
				out[r.Detector+" "+r.Culprit] = r
				continue
			}
			out[r.Detector] = r
		}
		return out
	}

	all := read("range=24h")
	if len(all) != 5 {
		t.Fatalf("all issues = %+v, want the exception and four performance issues", all)
	}
	if exc := read("range=24h&source=exception"); len(exc) != 1 || exc[0].Source != "exception" || exc[0].Detector != "" {
		t.Fatalf("source=exception = %+v, want the one exception without a detector", exc)
	}
	perf := read("range=24h&source=performance")
	if len(perf) != 4 {
		t.Fatalf("source=performance = %+v, want four", perf)
	}
	got := byDetector(perf)
	n1 := got[perfissues.DetectorNPlusOne]
	if n1.Source != "performance" || n1.Title != "N+1 query: "+perftest.QuerySubject || n1.Culprit != "GET /reports/orders" || n1.Status != "unresolved" ||
		n1.Occurrences != 13 || n1.AffectedConsumers != 4 {
		t.Errorf("n+1 issue = %+v, want 13 occurrences of 4 consumers", n1)
	}
	var series uint64
	for _, c := range n1.Series {
		series += c
	}
	if series != 13 {
		t.Errorf("n+1 series sums to %d, want 13: %v", series, n1.Series)
	}
	if len(n1.Environments) != 2 || n1.Environments[0].Name != "production" || n1.Environments[0].Occurrences != 12 || n1.Environments[0].RangeOccurrences != 12 ||
		n1.Environments[1].Name != "staging" || n1.Environments[1].Occurrences != 1 {
		t.Errorf("n+1 environments = %+v, want 12 in production and 1 in staging", n1.Environments)
	}
	if s := got[perfissues.DetectorSlowQuery]; s.Title != "Slow query: "+perftest.SlowQuerySubject || s.Occurrences != 1 || s.Culprit != "GET /orders" {
		t.Errorf("slow query issue = %+v", s)
	}
	slowInReport := got[perfissues.DetectorSlowQuery+" GET /reports/orders"]
	if slowInReport.Occurrences != 1 || slowInReport.ID == "" {
		t.Errorf("slow query issue of /reports/orders = %+v", slowInReport)
	}
	if r := got[perfissues.DetectorRepeatedHTTP]; r.Title != "Repeated outbound call: "+perftest.CallSubject || r.Occurrences != 1 || r.Culprit != "POST /checkout" {
		t.Errorf("repeated call issue = %+v", r)
	}
	if staging := byDetector(read("range=24h&source=performance&env=staging")); len(staging) != 1 || staging[perfissues.DetectorNPlusOne].Occurrences != 1 {
		t.Errorf("staging = %+v, want the n+1 issue once", staging)
	}

	type detail struct {
		perfSummary
		Samples  []json.RawMessage `json:"samples"`
		Evidence []perfEvidence    `json:"evidence"`
	}
	var d detail
	if code := get(mine.ReadKey, "/api/v1/issues/"+n1.ID+"?range=24h", &d); code != http.StatusOK {
		t.Fatalf("detail: status %d", code)
	}
	if d.Detector != perfissues.DetectorNPlusOne || d.Occurrences != 13 || len(d.Samples) != 0 || len(d.Evidence) != 10 {
		t.Fatalf("detail = %s with %d occurrences, %d samples and %d evidence rows, want 13, 0 and 10", d.Detector, d.Occurrences, len(d.Samples), len(d.Evidence))
	}
	newest := nPlusOne[0]
	if e := d.Evidence[0]; e.TraceID != newest.TraceID || e.SpanID != perftest.ChildSpanID(0) || e.ParentSpanID != perftest.RootSpanID || e.Calls != 11 ||
		e.TotalMs != 66 || e.MaxMs != 6 || e.Subject != perftest.QuerySubject || e.DepSystem != "postgresql" || e.DepTarget != "shop" ||
		e.RootMethod != "GET" || e.RootPath != "/reports/orders" || e.ConsumerID != "consumer-1" || e.Environment != "production" ||
		!e.Timestamp.Equal(newest.Start.Add(time.Millisecond)) {
		t.Errorf("newest evidence = %+v", e)
	}
	for i := 1; i < len(d.Evidence); i++ {
		if d.Evidence[i].Timestamp.After(d.Evidence[i-1].Timestamp) {
			t.Errorf("evidence not newest first at %d: %v after %v", i, d.Evidence[i].Timestamp, d.Evidence[i-1].Timestamp)
		}
	}
	// An exception Issue has samples and an empty evidence list.
	var excDetail detail
	excID := read("range=24h&source=exception")[0].ID
	if code := get(mine.ReadKey, "/api/v1/issues/"+excID+"?range=24h", &excDetail); code != http.StatusOK || len(excDetail.Samples) != 1 || excDetail.Evidence == nil || len(excDetail.Evidence) != 0 {
		t.Errorf("exception detail: status %d, %d samples, evidence %v", code, len(excDetail.Samples), excDetail.Evidence)
	}
	// Another project's key reads neither the Issue nor the trace's findings.
	if code := get(theirs.ReadKey, "/api/v1/issues/"+n1.ID, nil); code != http.StatusNotFound {
		t.Errorf("another project's read of the issue: status %d, want 404", code)
	}
	if code := get(theirs.ReadKey, "/api/v1/traces/"+both.TraceID, nil); code != http.StatusNotFound {
		t.Errorf("another project's read of the trace: status %d, want 404", code)
	}

	// The trace with two findings names both, each on its offender span and with its Issue.
	findings := readTrace(mine.ReadKey, both.TraceID).PerformanceIssues
	if len(findings) != 2 {
		t.Fatalf("trace findings = %+v, want two", findings)
	}
	if f := findings[0]; f.Detector != perfissues.DetectorNPlusOne || f.IssueID != n1.ID || f.SpanID != perftest.ChildSpanID(0) ||
		f.ParentSpanID != perftest.RootSpanID || f.Calls != 11 || f.TotalMs != 66 || f.Subject != perftest.QuerySubject {
		t.Errorf("n+1 finding = %+v", f)
	}
	if f := findings[1]; f.Detector != perfissues.DetectorSlowQuery || f.IssueID != slowInReport.ID || f.SpanID != "0000000000003000" || f.Calls != 1 || f.TotalMs != 1200 {
		t.Errorf("slow query finding = %+v", f)
	}
	if got := readTrace(mine.ReadKey, quiet.TraceID).PerformanceIssues; len(got) != 0 {
		t.Errorf("quiet trace findings = %+v, want none", got)
	}
}
