//go:build integration

package query_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/deploys"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/testutil"
)

type inferredDeploy struct {
	ID         string    `json:"id"`
	Release    string    `json:"release"`
	Commit     string    `json:"commit"`
	AppID      string    `json:"app_id"`
	URL        string    `json:"url"`
	DeployedAt time.Time `json:"deployed_at"`
	FirstSeen  time.Time `json:"first_seen"`
	LastSeen   time.Time `json:"last_seen"`
	Source     string    `json:"source"`
	PreviousID string    `json:"previous_id"`
	Rollback   bool      `json:"rollback"`
}

type inferenceFixture struct {
	t       *testing.T
	ctx     context.Context
	seed    bootstrap.Result
	inserts pipeline.Inserters
	job     *deploys.Inferrer
	now     time.Time
	baseURL string
}

func newInferenceFixture(t *testing.T) *inferenceFixture {
	t.Helper()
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
	t.Cleanup(func() { _ = conn.Close() })
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	f := &inferenceFixture{t: t, ctx: ctx, seed: seed, inserts: pipeline.ClickHouseInserters(conn), now: time.Now().UTC().Truncate(time.Minute)}
	f.job = deploys.New(pool, conn, logger, deploys.Options{Now: func() time.Time { return f.now }})

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q).WithDeploys(pool), nil)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	f.baseURL = ts.URL
	return f
}

// ago is a time minutesAgo before the fixture's clock, inside that minute.
func (f *inferenceFixture) ago(minutesAgo int) time.Time {
	return f.now.Add(-time.Duration(minutesAgo)*time.Minute + 7*time.Second)
}

func (f *inferenceFixture) requests(app uuid.UUID, release, commit string, at ...time.Time) {
	f.t.Helper()
	rows := make([]pipeline.RequestRow, len(at))
	for i, ts := range at {
		rows[i] = pipeline.RequestRow{ProjectID: f.seed.ProjectID, AppID: app, Environment: "production", Timestamp: ts, Method: "GET", Path: "/orders", RawPath: "/orders", StatusCode: 200, ResponseTimeMs: 10, Release: release, Commit: commit}
	}
	if err := f.inserts.Requests(f.ctx, rows); err != nil {
		f.t.Fatal(err)
	}
}

func (f *inferenceFixture) report(rows ...pipeline.DeployRow) {
	f.t.Helper()
	for i := range rows {
		rows[i].ProjectID, rows[i].Environment = f.seed.ProjectID, "production"
	}
	if err := f.inserts.Deploys(f.ctx, rows); err != nil {
		f.t.Fatal(err)
	}
}

func (f *inferenceFixture) run() {
	f.t.Helper()
	if err := f.job.Run(f.ctx); err != nil {
		f.t.Fatal(err)
	}
}

// advance moves the clock and runs the job, as the minute job does.
func (f *inferenceFixture) advance(d time.Duration) {
	f.t.Helper()
	f.now = f.now.Add(d)
	f.run()
}

// changes reads the deploys API, newest first; app narrows to one app.
func (f *inferenceFixture) changes(app uuid.UUID) []inferredDeploy {
	f.t.Helper()
	q := url.Values{"range": {"7d"}}
	if app != uuid.Nil {
		q.Set("app", app.String())
	}
	var out struct {
		Deploys []inferredDeploy `json:"deploys"`
	}
	f.get("/api/v1/deploys/changes?"+q.Encode(), &out)
	return out.Deploys
}

func (f *inferenceFixture) get(path string, into any) {
	f.t.Helper()
	req, _ := http.NewRequestWithContext(f.ctx, http.MethodGet, f.baseURL+path, nil)
	req.Header.Set("Authorization", "Bearer "+f.seed.ReadKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		f.t.Fatalf("GET %s: status %d: %s", path, resp.StatusCode, body)
	}
	if err := json.Unmarshal(body, into); err != nil {
		f.t.Fatal(err)
	}
}

func releases(ds []inferredDeploy) []string {
	out := make([]string, len(ds))
	for i, d := range ds {
		out[i] = d.Release
	}
	return out
}

func sameMinute(t *testing.T, name string, got, want time.Time) {
	t.Helper()
	if !got.Truncate(time.Minute).Equal(want.Truncate(time.Minute)) {
		t.Errorf("%s = %s, want the minute of %s", name, got, want)
	}
}

func TestRequestsOnV4ThenV5GiveTwoDeploysInOrder(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	f.requests(app, "v4", "c4", f.ago(30), f.ago(20))
	f.advance(0)
	f.requests(app, "v4", "c4", f.ago(9))
	f.requests(app, "v5", "c5", f.ago(8), f.ago(2))
	f.advance(time.Minute)

	got := f.changes(app)
	if len(got) != 2 || got[0].Release != "v5" || got[1].Release != "v4" {
		t.Fatalf("deploys = %v, want [v5 v4]", releases(got))
	}
	v5, v4 := got[0], got[1]
	// The clock moved one minute since the requests were written.
	sameMinute(t, "v4 first seen", v4.FirstSeen, f.ago(31))
	sameMinute(t, "v5 first seen", v5.FirstSeen, f.ago(9))
	sameMinute(t, "v5 last seen", v5.LastSeen, f.ago(3))
	sameMinute(t, "v5 deployed_at", v5.DeployedAt, f.ago(9))
	if v5.Commit != "c5" || v5.Source != "inferred" || v5.AppID != app.String() {
		t.Errorf("v5 = %+v", v5)
	}
	if v5.PreviousID != v4.ID || v4.PreviousID != "" {
		t.Errorf("previous: v5 -> %q, v4 -> %q, want v5 -> %q and v4 -> none", v5.PreviousID, v4.PreviousID, v4.ID)
	}
}

func TestAReleaseThatSortsLowerButShippedLaterIsOrderedLater(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	f.requests(app, "v10.0.0", "", f.ago(40))
	f.advance(0)
	f.requests(app, "v9.9.9-hotfix", "", f.ago(5))
	f.advance(time.Minute)

	got := f.changes(app)
	if len(got) != 2 || got[0].Release != "v9.9.9-hotfix" || got[1].Release != "v10.0.0" {
		t.Fatalf("deploys = %v, want [v9.9.9-hotfix v10.0.0]", releases(got))
	}
	if got[0].PreviousID != got[1].ID {
		t.Errorf("hotfix previous = %q, want the v10.0.0 deploy %q", got[0].PreviousID, got[1].ID)
	}
}

func TestAnExplicitReportMergesIntoTheInferredDeploy(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	f.requests(app, "v4", "c4", f.ago(30))
	f.requests(app, "v5", "c5", f.ago(8))
	reportedAt := f.ago(9).Add(-20 * time.Second)
	f.report(pipeline.DeployRow{AppID: app, Release: "v5", Commit: "c5", URL: "https://ci.example/runs/5", DeployedAt: reportedAt})
	f.advance(0)

	got := f.changes(app)
	if len(got) != 2 {
		t.Fatalf("deploys = %v, want one per release", releases(got))
	}
	v5 := got[0]
	if v5.Release != "v5" || v5.Source != "both" || v5.URL != "https://ci.example/runs/5" {
		t.Errorf("v5 = %+v, want source both with the report's URL", v5)
	}
	if !v5.DeployedAt.Equal(reportedAt.Truncate(time.Millisecond)) {
		t.Errorf("v5 deployed_at = %s, want the reported %s", v5.DeployedAt, reportedAt)
	}
	sameMinute(t, "v5 first seen", v5.FirstSeen, f.ago(8))
	if got[1].Source != "inferred" {
		t.Errorf("v4 source = %q, want inferred", got[1].Source)
	}

	f.advance(time.Minute)
	if again := f.changes(app); len(again) != 2 || again[0].Source != "both" {
		t.Errorf("after another run: %+v", again)
	}
}

func TestAProjectWideReportAppliesToEveryApp(t *testing.T) {
	f := newInferenceFixture(t)
	web, worker := f.seed.AppID, uuid.New()
	f.requests(web, "v5", "c5", f.ago(8))
	f.requests(worker, "v5", "c5", f.ago(6))
	f.report(pipeline.DeployRow{Release: "v5", URL: "https://ci.example/runs/5", DeployedAt: f.ago(10)})
	f.advance(0)

	for name, app := range map[string]uuid.UUID{"web": web, "worker": worker} {
		got := f.changes(app)
		if len(got) != 1 || got[0].Source != "both" || got[0].URL != "https://ci.example/runs/5" {
			t.Errorf("%s deploys = %+v, want one merged deploy", name, got)
		}
	}
}

func TestBackfillFindsRetainedDeploysAndRerunningAddsNoDuplicates(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	day := 24 * 60
	f.requests(app, "v1", "", f.ago(3*day), f.ago(3*day-30))
	f.requests(app, "v2", "", f.ago(2*day), f.ago(day))
	f.requests(app, "v3", "", f.ago(60))
	f.run()

	got := f.changes(app)
	if len(got) != 3 || got[0].Release != "v3" || got[2].Release != "v1" {
		t.Fatalf("deploys = %v, want [v3 v2 v1]", releases(got))
	}
	sameMinute(t, "v2 first seen", got[1].FirstSeen, f.ago(2*day))
	sameMinute(t, "v2 last seen", got[1].LastSeen, f.ago(day))

	f.advance(time.Minute)
	f.advance(time.Minute)
	if again := f.changes(app); len(again) != 3 || again[1].ID != got[1].ID {
		t.Errorf("after re-running: %v, want the same three deploys", releases(again))
	}
}

func TestAConstantReleaseAndCommitIsOneDeploy(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	for minutes := 301; minutes >= 1; minutes -= 60 {
		f.requests(app, "latest", "", f.ago(minutes))
		f.advance(0)
	}
	got := f.changes(app)
	if len(got) != 1 || got[0].Release != "latest" {
		t.Fatalf("deploys = %v, want one", releases(got))
	}
	sameMinute(t, "last seen", got[0].LastSeen, f.ago(1))
}

func TestDeploysOfOtherAppsAreNotInAnAppsList(t *testing.T) {
	f := newInferenceFixture(t)
	f.requests(f.seed.AppID, "v1", "", f.ago(10))
	f.requests(uuid.New(), "other-v1", "", f.ago(10))
	f.run()

	if got := f.changes(f.seed.AppID); len(got) != 1 || got[0].Release != "v1" {
		t.Errorf("app deploys = %v, want [v1]", releases(got))
	}
	if all := f.changes(uuid.Nil); len(all) != 2 {
		t.Errorf("project deploys = %v, want both apps'", releases(all))
	}
	var markers struct {
		Deploys []inferredDeploy `json:"deploys"`
	}
	f.get("/api/v1/deploys?range=7d", &markers)
	if len(markers.Deploys) != 2 {
		t.Errorf("deploy markers = %v, want both apps'", releases(markers.Deploys))
	}
}

// runDeployInference runs the inference job once, as the minute job would
// well after the reports it should merge arrived, so that a report that
// matches no traffic has become a Deploy of its own.
func runDeployInference(t *testing.T, pool *pgxpool.Pool, conn driver.Conn) {
	t.Helper()
	job := deploys.New(pool, conn, testutil.Logger(t), deploys.Options{Now: func() time.Time { return time.Now().Add(2 * time.Hour) }})
	if err := job.Run(context.Background()); err != nil {
		t.Fatal(err)
	}
}
