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

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
)

type issueSummary struct {
	ID                string     `json:"id"`
	App               string     `json:"app"`
	Source            string     `json:"source"`
	Title             string     `json:"title"`
	Culprit           string     `json:"culprit"`
	Status            string     `json:"status"`
	Regressed         bool       `json:"regressed"`
	RegressedAt       *time.Time `json:"regressed_at"`
	FirstSeen         time.Time  `json:"first_seen"`
	LastSeen          time.Time  `json:"last_seen"`
	Occurrences       uint64     `json:"occurrences"`
	AffectedConsumers uint64     `json:"affected_consumers"`
	Series            []uint64   `json:"series"`
	Environments      []struct {
		Name             string `json:"name"`
		Occurrences      uint64 `json:"occurrences"`
		RangeOccurrences uint64 `json:"range_occurrences"`
	} `json:"environments"`
}

type issueList struct {
	Buckets []time.Time    `json:"buckets"`
	Issues  []issueSummary `json:"issues"`
}

type issueDetail struct {
	issueSummary
	Samples []struct {
		Environment string `json:"environment"`
		Message     string `json:"message"`
		StackTrace  string `json:"stack_trace"`
		TraceID     string `json:"trace_id"`
		Request     struct {
			Method     string `json:"method"`
			Path       string `json:"path"`
			StatusCode int    `json:"status_code"`
		} `json:"request"`
	} `json:"samples"`
	Incidents []struct {
		Reference string `json:"reference"`
		Role      string `json:"role"`
	} `json:"incidents"`
}

// TestIssues seeds exceptions in two environments and a second project, runs
// the Issue upkeep and checks the list and the detail the Errors page reads.
func TestIssues(t *testing.T) {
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

	const trace = "Traceback (most recent call last):\n  File \"/app/orders.py\", line 42, in load\n    raise KeyError(order_id)\nKeyError: 'x'"
	now := time.Now().UTC().Truncate(time.Minute)
	exc := func(p bootstrap.Result, env, msg, payload, consumer string, ago time.Duration) pipeline.LogRow {
		return pipeline.LogRow{
			ProjectID: p.ProjectID, AppID: p.AppID, Environment: env, Timestamp: now.Add(-ago), Level: "ERROR", Message: msg,
			LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500, ConsumerID: consumer,
			TraceID: "4bf92f3577b34da6a3ce929d0e0e4736", Payload: payload,
			Fingerprint: fingerprint.OfLog(msg, payload, ""), FingerprintVersion: fingerprint.Version,
		}
	}
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{
		exc(mine, "production", "KeyError: order 1 not found", trace, "alice", 30*time.Minute),
		exc(mine, "production", "KeyError: order 2 not found", trace, "bob", 20*time.Minute),
		exc(mine, "production", "KeyError: order 3 not found", trace, "alice", 10*time.Minute),
		exc(mine, "staging", "KeyError: order 4 not found", trace, "carol", 15*time.Minute),
		exc(mine, "production", "ValueError: bad qty", "", "alice", 5*time.Minute),
		exc(theirs, "production", "KeyError: order 9 not found", trace, "mallory", 10*time.Minute),
	}); err != nil {
		t.Fatal(err)
	}
	up := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute})
	if err := up.Run(ctx); err != nil {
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
	list := func(query string) issueList {
		t.Helper()
		var out issueList
		if code := get(mine.ReadKey, "/api/v1/issues?"+query, &out); code != http.StatusOK {
			t.Fatalf("list %q: status %d", query, code)
		}
		return out
	}

	out := list("range=24h")
	if len(out.Issues) != 2 {
		t.Fatalf("issues = %+v, want mine only (two defects)", out.Issues)
	}
	// Newest first: the ValueError was last seen 5 minutes ago, the KeyError 10.
	if out.Issues[0].Title != "ValueError: bad qty" || out.Issues[1].Culprit != "/app/orders.py:load" {
		t.Fatalf("order/titles = %q, %q", out.Issues[0].Title, out.Issues[1].Culprit)
	}
	key := out.Issues[1]
	if key.Occurrences != 4 || key.AffectedConsumers != 3 || key.App != "storefront" || key.Status != "unresolved" || key.Source != "exception" {
		t.Errorf("KeyError issue = %+v", key)
	}
	if len(key.Environments) != 2 || key.Environments[0].Name != "production" || key.Environments[0].Occurrences != 3 || key.Environments[1].Name != "staging" || key.Environments[1].Occurrences != 1 {
		t.Errorf("environments = %+v", key.Environments)
	}
	var sum uint64
	for _, n := range key.Series {
		sum += n
	}
	if len(key.Series) != len(out.Buckets) || sum != 4 {
		t.Errorf("series %v over %d buckets, want 4 occurrences", key.Series, len(out.Buckets))
	}
	if !key.FirstSeen.Equal(now.Add(-30*time.Minute)) || !key.LastSeen.Equal(now.Add(-10*time.Minute)) {
		t.Errorf("first/last seen = %s / %s", key.FirstSeen, key.LastSeen)
	}

	if got := list("range=24h&sort=occurrences"); got.Issues[0].ID != key.ID {
		t.Errorf("sorted by occurrences, first = %q", got.Issues[0].Title)
	}
	if got := list("range=24h&env=staging"); len(got.Issues) != 1 || got.Issues[0].ID != key.ID || got.Issues[0].Occurrences != 1 {
		t.Errorf("staging only = %+v", got.Issues)
	}
	if got := list("range=24h&status=resolved"); len(got.Issues) != 0 {
		t.Errorf("resolved = %+v", got.Issues)
	}
	if got := list("range=24h&app=" + mine.AppID.String()); len(got.Issues) != 2 {
		t.Errorf("app filter = %+v", got.Issues)
	}
	if got := list("range=24h&app=" + theirs.AppID.String()); len(got.Issues) != 0 {
		t.Errorf("another project's app = %+v", got.Issues)
	}

	// An ignored Issue is hidden from the default list and shown by the status filter; a regressed one carries its flag.
	ignored := out.Issues[0].ID
	if _, err := pool.Exec(ctx, `UPDATE issues SET status = 'ignored', ignored_at = now() WHERE id = $1`, ignored); err != nil {
		t.Fatal(err)
	}
	if got := list("range=24h"); len(got.Issues) != 1 || got.Issues[0].ID != key.ID {
		t.Errorf("default list with an ignored issue = %+v", got.Issues)
	}
	if got := list("range=24h&status=ignored"); len(got.Issues) != 1 || got.Issues[0].ID != ignored || got.Issues[0].Status != "ignored" {
		t.Errorf("ignored list = %+v", got.Issues)
	}
	regressedAt := now.Add(-10 * time.Minute)
	if _, err := pool.Exec(ctx, `UPDATE issues SET regressed = true, regressed_at = $2 WHERE id = $1`, key.ID, regressedAt); err != nil {
		t.Fatal(err)
	}
	if got := list("range=24h&status=unresolved"); len(got.Issues) != 1 || !got.Issues[0].Regressed || got.Issues[0].RegressedAt == nil || !got.Issues[0].RegressedAt.Equal(regressedAt) {
		t.Errorf("regressed issue = %+v", got.Issues)
	}

	var d issueDetail
	if code := get(mine.ReadKey, "/api/v1/issues/"+key.ID+"?range=24h", &d); code != http.StatusOK {
		t.Fatalf("detail: status %d", code)
	}
	if d.Occurrences != 4 || len(d.Samples) != 4 || d.Samples[0].Environment != "production" ||
		d.Samples[0].StackTrace != trace || d.Samples[0].TraceID == "" || d.Samples[0].Request.Path != "/orders/{id}" || d.Samples[0].Request.StatusCode != 500 {
		t.Errorf("detail = %+v", d)
	}
	if len(d.Incidents) != 0 {
		t.Errorf("incidents of an Issue no Incident names = %+v", d.Incidents)
	}
	// The Issue lists the Incidents it caused or contributed to, with its role.
	var fp string
	if err := pool.QueryRow(ctx, `SELECT fingerprint FROM issues WHERE id = $1`, key.ID).Scan(&fp); err != nil {
		t.Fatal(err)
	}
	for ref, role := range map[int]string{1: "cause", 2: "related"} {
		id := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO incidents (id, project_id, ref, environment, app_ids, title, cause_key, started_at, last_alert_at, cause_fingerprint)
			VALUES ($1, $2, $3, 'production', ARRAY[$4::uuid], 'Disk full', 'k', now(), now(), CASE WHEN $5 = 'cause' THEN $6 END)`, id, mine.ProjectID, ref, mine.AppID, role, fp); err != nil {
			t.Fatal(err)
		}
		if role == "related" {
			if _, err := pool.Exec(ctx, `INSERT INTO incident_related_issues (incident_id, fingerprint, share) VALUES ($1, $2, 0.3)`, id, fp); err != nil {
				t.Fatal(err)
			}
		}
	}
	if code := get(mine.ReadKey, "/api/v1/issues/"+key.ID+"?range=24h", &d); code != http.StatusOK {
		t.Fatalf("detail with incidents: status %d", code)
	}
	roles := map[string]string{}
	for _, in := range d.Incidents {
		roles[in.Reference] = in.Role
	}
	if len(roles) != 2 || roles["INC-1"] != "cause" || roles["INC-2"] != "related" {
		t.Errorf("incident roles = %v, want INC-1 cause and INC-2 related", roles)
	}
	if code := get(mine.ReadKey, fmt.Sprintf("/api/v1/issues/%s", out.Issues[0].ID[:0]+"00000000-0000-0000-0000-000000000000"), nil); code != http.StatusNotFound {
		t.Errorf("unknown issue: status %d", code)
	}
	if code := get(theirs.ReadKey, "/api/v1/issues/"+key.ID, nil); code != http.StatusNotFound {
		t.Errorf("another project's issue: status %d, want 404", code)
	}
}

// TestResponseIssues: error responses are Issues next to exceptions; the list
// carries their status, server-caused state and example and filters by source.
func TestResponseIssues(t *testing.T) {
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
	now := time.Now().UTC().Truncate(time.Minute)
	resp := func(status uint16, body string, ago time.Duration) pipeline.RequestRow {
		return pipeline.RequestRow{
			ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: now.Add(-ago), Method: "POST", Path: "/uploads",
			RawPath: "/uploads", StatusCode: status, ResponsePayload: body, Sampled: true,
			Fingerprint: fingerprint.Response(status, body), FingerprintVersion: fingerprint.Version,
		}
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, []pipeline.RequestRow{
		resp(412, `{"message":"Insufficient disk space"}`, 20*time.Minute),
		resp(412, `{"message":"Insufficient disk space"}`, 10*time.Minute),
		resp(500, `{"message":"User 7 not found"}`, 15*time.Minute),
		resp(401, `{"message":"invalid token"}`, 15*time.Minute),
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{{
		ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: now.Add(-5 * time.Minute), Level: "ERROR",
		Message: "ValueError: bad qty", LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders", StatusCode: 500,
		Fingerprint: fingerprint.OfLog("ValueError: bad qty", "", ""), FingerprintVersion: fingerprint.Version,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute}).Run(ctx); err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q).WithIssues(pool), nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	list := func(query string) []struct {
		Source       string `json:"source"`
		Title        string `json:"title"`
		StatusCode   *int   `json:"status_code"`
		ServerCaused string `json:"server_caused"`
		Example      string `json:"example"`
		Occurrences  uint64 `json:"occurrences"`
	} {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/issues?range=24h"+query, nil)
		r.Header.Set("Authorization", "Bearer "+mine.ReadKey)
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		var out struct {
			Issues []struct {
				Source       string `json:"source"`
				Title        string `json:"title"`
				StatusCode   *int   `json:"status_code"`
				ServerCaused string `json:"server_caused"`
				Example      string `json:"example"`
				Occurrences  uint64 `json:"occurrences"`
			} `json:"issues"`
		}
		if res.StatusCode != http.StatusOK {
			t.Fatalf("list %q: status %d", query, res.StatusCode)
		}
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Issues
	}
	if got := list(""); len(got) != 3 {
		t.Fatalf("all sources = %+v, want the exception, the 500 and the 412 (not the 401)", got)
	}
	if got := list("&source=exception"); len(got) != 1 || got[0].Title != "ValueError: bad qty" {
		t.Errorf("exceptions = %+v", got)
	}
	got := list("&source=response&sort=occurrences")
	if len(got) != 2 || got[0].Title != "412 Insufficient disk space" || got[0].Occurrences != 2 ||
		got[0].ServerCaused != "suggested" || got[0].Example != "Insufficient disk space" || got[0].StatusCode == nil || *got[0].StatusCode != 412 {
		t.Fatalf("responses = %+v", got)
	}
	if got[1].Title != "500 User <n> not found" || got[1].ServerCaused != "" || got[1].Example != "User 7 not found" {
		t.Errorf("500 issue = %+v", got[1])
	}
}
