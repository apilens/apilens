//go:build integration

package query_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
)

type consumerCounts struct {
	Consumers uint64 `json:"consumers"`
	New       uint64 `json:"new"`
	Returning uint64 `json:"returning"`
}

type consumersList struct {
	BucketSeconds int            `json:"bucket_seconds"`
	Summary       consumerCounts `json:"summary"`
	Totals        split          `json:"totals"`
	Total         uint64         `json:"total"`
	Points        []struct {
		TS time.Time `json:"ts"`
		consumerCounts
	} `json:"points"`
	Consumers []struct {
		ConsumerID    string    `json:"consumer_id"`
		ConsumerName  string    `json:"consumer_name"`
		ConsumerGroup string    `json:"consumer_group"`
		FirstSeen     time.Time `json:"first_seen"`
		LastSeen      time.Time `json:"last_seen"`
		New           bool      `json:"new"`
		split
		Sparkline        []uint64 `json:"sparkline"`
		SummaryRequests  *uint64  `json:"summary_requests"`
		DBMsPerRequest   *float64 `json:"db_ms_per_request"`
		HTTPMsPerRequest *float64 `json:"http_ms_per_request"`
	} `json:"consumers"`
}

type consumerDetail struct {
	ConsumerID    string    `json:"consumer_id"`
	ConsumerName  string    `json:"consumer_name"`
	ConsumerGroup string    `json:"consumer_group"`
	FirstSeen     time.Time `json:"first_seen"`
	New           bool      `json:"new"`
	Summary       struct {
		split
	} `json:"summary"`
	Points []struct {
		split
	} `json:"points"`
	TopEndpoints []struct {
		Method string `json:"method"`
		Path   string `json:"path"`
		split
	} `json:"top_endpoints"`
	RecentRequests []struct {
		ID         string `json:"id"`
		StatusCode uint16 `json:"status_code"`
		ConsumerID string `json:"consumer_id"`
	} `json:"recent_requests"`
	RecentErrors []struct {
		StatusCode uint16 `json:"status_code"`
	} `json:"recent_errors"`
}

type groupTraffic struct {
	Total  uint64 `json:"total"`
	Groups []struct {
		Group     string `json:"group"`
		Consumers uint64 `json:"consumers"`
		split
		Sparkline []uint64 `json:"sparkline"`
	} `json:"groups"`
}

// TestConsumers drives the consumer list, detail and group traffic against
// ClickHouse: new vs returning from first_seen (api_consumers), sparklines,
// SDK-reported groups, sort, search, paging and project isolation.
func TestConsumers(t *testing.T) {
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

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q), nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	get := func(key, path string, out any) int {
		t.Helper()
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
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

	now := time.Now().UTC()
	row := func(p bootstrap.Result, ago time.Duration, code uint16, consumer, name, group string) pipeline.RequestRow {
		return pipeline.RequestRow{
			ProjectID: p.ProjectID, AppID: p.AppID, Environment: "production", Timestamp: now.Add(-ago),
			Method: "GET", Path: "/orders", RawPath: "/orders", StatusCode: code, ResponseTimeMs: 10,
			ConsumerID: consumer, ConsumerName: name, ConsumerGroup: group,
		}
	}
	login := row(mine, 9*time.Minute, 200, "old", "Old Co", "Internal")
	login.Method, login.Path, login.RawPath = "POST", "/login", "/login"
	// Dependency summaries (ADR 0012): two of old's four requests in the
	// hour carry one, fresh's carry none. The other project's consumers have
	// their own, far larger, to show none of it leaks.
	dep := func(kind string, ms float64) pipeline.Dependency {
		return pipeline.Dependency{Kind: kind, System: kind, Target: "t", Operation: "GET", Calls: 1, TotalMs: ms, MaxMs: ms}
	}
	login.Deps = []pipeline.Dependency{dep("db", 30), dep("db", 10), dep("http", 100)}
	oldDB := row(mine, 8*time.Minute, 200, "old", "Old Co", "Internal")
	oldDB.Deps = []pipeline.Dependency{dep("db", 20.5), dep("cache", 7)}
	theirOld, theirMallory := row(theirs, 15*time.Minute, 200, "old", "Mallory", "Internal"), row(theirs, 15*time.Minute, 200, "mallory", "Mallory", "")
	theirOld.Deps = []pipeline.Dependency{dep("db", 9000), dep("http", 5)}
	theirMallory.Deps = []pipeline.Dependency{dep("db", 1), dep("http", 500)}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, []pipeline.RequestRow{
		// "old" was first seen three days ago in Partners and is back in the
		// last hour in Internal; its latest request reports no group.
		row(mine, 72*time.Hour, 200, "old", "Old Co", "Partners"),
		row(mine, 10*time.Minute, 200, "old", "Old Co", "Internal"),
		oldDB,
		row(mine, 5*time.Minute, 500, "old", "Old Corp", ""),
		login,
		// "fresh" is first seen in the last hour, with no group.
		row(mine, 20*time.Minute, 404, "fresh", "Fresh", ""),
		row(mine, 2*time.Minute, 200, "fresh", "Fresh", ""),
		// Anonymous traffic is not a consumer, but counts for its group.
		row(mine, 3*time.Minute, 200, "", "", "Internal"),
		// Another project's "old" is new there and never shows up here.
		theirOld,
		theirMallory,
	}); err != nil {
		t.Fatal(err)
	}

	var list consumersList
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h", &list); code != http.StatusOK {
		t.Fatalf("list: %d", code)
	}
	if list.Summary != (consumerCounts{Consumers: 2, New: 1, Returning: 1}) || list.Total != 2 || list.Totals != (split{6, 4, 1, 1}) {
		t.Fatalf("1h summary = %+v total %d totals %+v", list.Summary, list.Total, list.Totals)
	}
	if len(list.Consumers) != 2 || list.Consumers[0].ConsumerID != "old" || list.Consumers[1].ConsumerID != "fresh" {
		t.Fatalf("1h consumers = %+v", list.Consumers)
	}
	old, fresh := list.Consumers[0], list.Consumers[1]
	if old.split != (split{4, 3, 0, 1}) || old.ConsumerName != "Old Corp" || old.New || old.ConsumerGroup != "Internal" {
		t.Fatalf("old = %+v", old)
	}
	if d := now.Add(-72 * time.Hour).Sub(old.FirstSeen); d < -time.Second || d > time.Second {
		t.Fatalf("old first_seen = %v, want %v", old.FirstSeen, now.Add(-72*time.Hour))
	}
	if d := now.Add(-5 * time.Minute).Sub(old.LastSeen); d < -time.Second || d > time.Second {
		t.Fatalf("old last_seen = %v", old.LastSeen)
	}
	if fresh.split != (split{2, 1, 1, 0}) || !fresh.New || fresh.ConsumerGroup != "" {
		t.Fatalf("fresh = %+v", fresh)
	}
	// Dependency time is only read when asked for.
	if old.SummaryRequests != nil || old.DBMsPerRequest != nil || old.HTTPMsPerRequest != nil {
		t.Fatalf("old carries dependency time without deps=true: %+v", old)
	}
	var withDeps consumersList
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&deps=true", &withDeps); code != http.StatusOK || len(withDeps.Consumers) != 2 {
		t.Fatalf("deps: %d %+v", code, withDeps)
	}
	// old: 2 of its 4 requests carry a summary; database (30+10) + 20.5 over
	// those 2, outbound 100 over those 2. Another project's 9000 ms is not in it.
	if c := withDeps.Consumers[0]; c.ConsumerID != "old" || c.SummaryRequests == nil || *c.SummaryRequests != 2 ||
		c.DBMsPerRequest == nil || *c.DBMsPerRequest != 30.25 || c.HTTPMsPerRequest == nil || *c.HTTPMsPerRequest != 50 || c.split != old.split {
		t.Fatalf("old with deps = %+v", c)
	}
	// fresh: no request with a summary, so no time rather than 0.
	if c := withDeps.Consumers[1]; c.ConsumerID != "fresh" || c.SummaryRequests == nil || *c.SummaryRequests != 0 || c.DBMsPerRequest != nil || c.HTTPMsPerRequest != nil {
		t.Fatalf("fresh with deps = %+v", c)
	}
	sum := func(xs []uint64) (n uint64) {
		for _, x := range xs {
			n += x
		}
		return n
	}
	if len(old.Sparkline) != 60 || sum(old.Sparkline) != 4 || sum(fresh.Sparkline) != 2 {
		t.Fatalf("sparklines: old %v, fresh %v", old.Sparkline, fresh.Sparkline)
	}
	// Per bucket: old in 4 buckets (returning), fresh first seen in one
	// bucket (new) and back in another (returning).
	var per consumerCounts
	for _, p := range list.Points {
		per.Consumers += p.Consumers
		per.New += p.New
		per.Returning += p.Returning
	}
	if len(list.Points) != 60 || per != (consumerCounts{Consumers: 6, New: 1, Returning: 5}) {
		t.Fatalf("1h points: %d, totals %+v", len(list.Points), per)
	}

	// Over 7 days old's first request falls in the range too: both new.
	if code := get(mine.ReadKey, "/api/v1/consumers?range=7d", &list); code != http.StatusOK {
		t.Fatalf("list 7d: %d", code)
	}
	if list.Summary != (consumerCounts{Consumers: 2, New: 2}) || !list.Consumers[0].New || list.Consumers[0].Requests != 5 {
		t.Fatalf("7d = %+v %+v", list.Summary, list.Consumers)
	}

	// Sort, search and paging.
	for _, tc := range []struct {
		query string
		total uint64
		ids   []string
	}{
		{"sort=errors", 2, []string{"old", "fresh"}},
		{"sort=last_seen", 2, []string{"fresh", "old"}},
		// A consumer without a summary sorts last, not as 0 first or last by chance.
		{"sort=db_ms", 2, []string{"old", "fresh"}},
		{"sort=http_ms", 2, []string{"old", "fresh"}},
		{"sort=http_ms&limit=1&offset=1", 2, []string{"fresh"}},
		{"search=CORP", 1, []string{"old"}},
		{"search=fre", 1, []string{"fresh"}},
		{"search=nobody", 0, nil},
		{"limit=1", 2, []string{"old"}},
		{"limit=1&offset=1", 2, []string{"fresh"}},
		{"limit=1&offset=5", 2, nil},
	} {
		list = consumersList{}
		if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&"+tc.query, &list); code != http.StatusOK {
			t.Fatalf("%s: %d", tc.query, code)
		}
		var ids []string
		for _, c := range list.Consumers {
			ids = append(ids, c.ConsumerID)
		}
		if list.Total != tc.total || !slices.Equal(ids, tc.ids) || list.Summary.Consumers != 2 {
			t.Fatalf("%s: total %d ids %v summary %+v", tc.query, list.Total, ids, list.Summary)
		}
	}
	if code := get(mine.ReadKey, "/api/v1/consumers?sort=nope", nil); code != http.StatusUnprocessableEntity {
		t.Fatalf("bad sort: %d, want 422", code)
	}

	// Group filter: the requests the SDK tagged with the group.
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&group=Internal", &list); code != http.StatusOK {
		t.Fatalf("list by group: %d", code)
	}
	if len(list.Consumers) != 1 || list.Consumers[0].ConsumerID != "old" || list.Consumers[0].Requests != 3 || list.Summary.Consumers != 1 || list.Totals.Requests != 3 {
		t.Fatalf("group Internal = %+v", list)
	}
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&group=Partners", &list); code != http.StatusOK {
		t.Fatalf("list by quiet group: %d", code)
	}
	if len(list.Consumers) != 0 || list.Summary.Consumers != 0 || list.Total != 0 || len(list.Points) != 60 {
		t.Fatalf("group Partners (not in the last hour) = %+v", list)
	}

	// A custom window (the Consumers chart's selection): 11 to 7 minutes ago holds old's requests
	// at 10, 9 (POST /login) and 8 minutes, and none of fresh's.
	win := "&from=" + now.Add(-11*time.Minute).Format(time.RFC3339) + "&to=" + now.Add(-7*time.Minute).Format(time.RFC3339)
	list = consumersList{}
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h"+win, &list); code != http.StatusOK {
		t.Fatalf("window: %d", code)
	}
	if len(list.Consumers) != 1 || list.Consumers[0].ConsumerID != "old" || list.Consumers[0].Requests != 3 || list.Summary.Consumers != 1 {
		t.Fatalf("window: %+v summary %+v", list.Consumers, list.Summary)
	}
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&from=nope&to=nope", nil); code != http.StatusUnprocessableEntity {
		t.Fatalf("bad window: %d, want 422", code)
	}

	// The Consumers filter bar: a status filter, and "contains" on the group and the route.
	for _, tc := range []struct {
		query string
		id    string
		reqs  uint64
	}{
		{"status=5xx", "old", 1},            // old's 500
		{"status=4xx", "fresh", 1},          // fresh's 404
		{"status=404,500", "fresh", 1},      // both users (one request each), tied, so by id
		{"group_contains=intern", "old", 3}, // the three requests tagged Internal
		{"path_contains=LOG", "old", 1},     // POST /login, ignoring case
	} {
		list = consumersList{}
		if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&"+tc.query, &list); code != http.StatusOK {
			t.Fatalf("%s: %d", tc.query, code)
		}
		if len(list.Consumers) == 0 || list.Consumers[0].ConsumerID != tc.id || list.Consumers[0].Requests != tc.reqs {
			t.Fatalf("%s: %+v", tc.query, list.Consumers)
		}
	}
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&status=4xxx", nil); code != http.StatusUnprocessableEntity {
		t.Fatalf("bad status: %d, want 422", code)
	}

	// Route filter (the Traffic page's Consumers card): only old called POST /login.
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&method=post&path=/login", &list); code != http.StatusOK {
		t.Fatalf("list by route: %d", code)
	}
	if len(list.Consumers) != 1 || list.Consumers[0].ConsumerID != "old" || list.Consumers[0].Requests != 1 || list.Summary.Consumers != 1 || list.Totals.Requests != 1 {
		t.Fatalf("POST /login = %+v", list)
	}
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&method=GET", &list); code != http.StatusOK {
		t.Fatalf("list by method: %d", code)
	}
	if list.Summary.Consumers != 2 || list.Totals.Requests != 5 {
		t.Fatalf("GET = %+v", list)
	}
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&app="+mine.AppID.String(), &list); code != http.StatusOK || list.Summary.Consumers != 2 {
		t.Fatalf("list by app: %d %+v", code, list.Summary)
	}
	if code := get(mine.ReadKey, "/api/v1/consumers?range=1h&app="+theirs.AppID.String(), &list); code != http.StatusOK || list.Summary.Consumers != 0 {
		t.Fatalf("list by another project's app: %d %+v", code, list.Summary)
	}

	// Group traffic: Internal has old's three tagged requests and the
	// anonymous one; Partners only shows up over 7 days.
	var groups groupTraffic
	if code := get(mine.ReadKey, "/api/v1/consumer-groups?range=1h", &groups); code != http.StatusOK {
		t.Fatalf("groups: %d", code)
	}
	if groups.Total != 1 || len(groups.Groups) != 1 {
		t.Fatalf("1h groups = %+v", groups)
	}
	if g := groups.Groups[0]; g.Group != "Internal" || g.Consumers != 1 || g.split != (split{4, 4, 0, 0}) || len(g.Sparkline) != 60 || sum(g.Sparkline) != 4 {
		t.Fatalf("Internal = %+v", g)
	}
	if code := get(mine.ReadKey, "/api/v1/consumer-groups?range=7d&sort=consumers", &groups); code != http.StatusOK {
		t.Fatalf("groups 7d: %d", code)
	}
	if groups.Total != 2 || len(groups.Groups) != 2 || groups.Groups[0].Group != "Internal" || groups.Groups[1].Group != "Partners" {
		t.Fatalf("7d groups = %+v", groups)
	}
	if code := get(mine.ReadKey, "/api/v1/consumer-groups?range=7d&search=part&limit=1", &groups); code != http.StatusOK || groups.Total != 1 || groups.Groups[0].Group != "Partners" {
		t.Fatalf("groups search: %d %+v", code, groups)
	}
	if code := get(mine.ReadKey, "/api/v1/consumer-groups?range=7d&offset=10", &groups); code != http.StatusOK || groups.Total != 2 || len(groups.Groups) != 0 {
		t.Fatalf("groups past the end: %d %+v", code, groups)
	}

	// Isolation: the other project sees its own "old" as new and nothing of mine.
	list = consumersList{}
	if code := get(theirs.ReadKey, "/api/v1/consumers?range=1h", &list); code != http.StatusOK {
		t.Fatalf("theirs: %d", code)
	}
	var ids []string
	for _, c := range list.Consumers {
		ids = append(ids, c.ConsumerID)
		if !c.New {
			t.Fatalf("theirs %s = %+v", c.ConsumerID, c)
		}
	}
	slices.Sort(ids)
	if !slices.Equal(ids, []string{"mallory", "old"}) || list.Summary.New != 2 {
		t.Fatalf("theirs = %v %+v", ids, list.Summary)
	}
	// Their dependency time is their own, and the sort follows it (and reads
	// the summaries without deps=true).
	for sort, want := range map[string][]string{"db_ms": {"old", "mallory"}, "http_ms": {"mallory", "old"}} {
		list = consumersList{}
		if code := get(theirs.ReadKey, "/api/v1/consumers?range=1h&sort="+sort, &list); code != http.StatusOK || len(list.Consumers) != 2 {
			t.Fatalf("theirs sort=%s: %d %+v", sort, code, list)
		}
		if got := []string{list.Consumers[0].ConsumerID, list.Consumers[1].ConsumerID}; !slices.Equal(got, want) {
			t.Fatalf("theirs sort=%s = %v, want %v", sort, got, want)
		}
		top := list.Consumers[0]
		if top.SummaryRequests == nil || *top.SummaryRequests != 1 {
			t.Fatalf("theirs sort=%s top = %+v", sort, top)
		}
		if v := map[string]*float64{"db_ms": top.DBMsPerRequest, "http_ms": top.HTTPMsPerRequest}[sort]; v == nil || *v != map[string]float64{"db_ms": 9000, "http_ms": 500}[sort] {
			t.Fatalf("theirs sort=%s top value = %v", sort, v)
		}
	}
	if code := get(theirs.ReadKey, "/api/v1/consumer-groups?range=1h", &groups); code != http.StatusOK || groups.Total != 1 || groups.Groups[0].split.Requests != 1 {
		t.Fatalf("their groups: %d %+v", code, groups)
	}

	// Detail.
	var d consumerDetail
	if code := get(mine.ReadKey, "/api/v1/consumers/old?range=1h", &d); code != http.StatusOK {
		t.Fatalf("detail: %d", code)
	}
	if d.ConsumerID != "old" || d.ConsumerName != "Old Corp" || d.New || d.ConsumerGroup != "Internal" {
		t.Fatalf("detail = %+v", d)
	}
	if d.Summary.split != (split{4, 3, 0, 1}) || len(d.Points) != 60 {
		t.Fatalf("detail summary = %+v, points %d", d.Summary, len(d.Points))
	}
	if len(d.TopEndpoints) != 2 || d.TopEndpoints[0].Path != "/orders" || d.TopEndpoints[0].split != (split{3, 2, 0, 1}) ||
		d.TopEndpoints[1].Method != "POST" || d.TopEndpoints[1].Path != "/login" {
		t.Fatalf("detail top endpoints = %+v", d.TopEndpoints)
	}
	if len(d.RecentRequests) != 4 || d.RecentRequests[0].ID == "" || len(d.RecentErrors) != 1 || d.RecentErrors[0].StatusCode != http.StatusInternalServerError {
		t.Fatalf("detail recent = %+v / %+v", d.RecentRequests, d.RecentErrors)
	}
	var page consumerDetail
	if code := get(mine.ReadKey, "/api/v1/consumers/old?range=1h&limit=2&offset=2", &page); code != http.StatusOK || len(page.RecentRequests) != 2 || len(page.RecentErrors) != 0 {
		t.Fatalf("detail page 2: %d %+v", code, page)
	}
	var fd consumerDetail
	if code := get(mine.ReadKey, "/api/v1/consumers/fresh?range=1h", &fd); code != http.StatusOK || !fd.New || fd.ConsumerGroup != "" || len(fd.RecentErrors) != 1 {
		t.Fatalf("fresh detail: %d %+v", code, fd)
	}
	for _, path := range []string{"/api/v1/consumers/nobody", "/api/v1/consumers/mallory"} {
		if code := get(mine.ReadKey, path, nil); code != http.StatusNotFound {
			t.Fatalf("%s: %d, want 404", path, code)
		}
	}
	if code := get(theirs.ReadKey, "/api/v1/consumers/fresh", nil); code != http.StatusNotFound {
		t.Fatalf("their read key on my consumer: %d, want 404", code)
	}
}
