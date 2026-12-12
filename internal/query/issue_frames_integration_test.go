//go:build integration

package query_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/stacktrace"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIssueQueryReturnsFrames reads an Issue whose exceptions arrived with
// frames: the Issue carries its representative stack, each sample its own.
func TestIssueQueryReturnsFrames(t *testing.T) {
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
	trace := func(line string) string {
		return "Traceback (most recent call last):\n  File \"/app/orders.py\", line " + line + ", in load\n    raise KeyError(order_id)\nKeyError: 'x'"
	}
	exc := func(msg, payload string, ago time.Duration) pipeline.LogRow {
		return pipeline.LogRow{
			ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: now.Add(-ago), Level: "ERROR", Message: msg,
			LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500,
			Payload: payload, Fingerprint: fingerprint.OfLog(msg, payload, ""), FingerprintVersion: fingerprint.Version,
			Frames: stacktrace.Parse(payload).JSON(),
		}
	}
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{
		exc("KeyError: 1", trace("40"), 30*time.Minute),
		exc("KeyError: 2", trace("42"), 10*time.Minute),
	}); err != nil {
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
	get := func(path string, out any) {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+mine.ReadKey)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: status %d", path, resp.StatusCode)
		}
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}

	var list issueList
	get("/api/v1/issues?range=24h", &list)
	if len(list.Issues) != 1 {
		t.Fatalf("issues = %+v", list.Issues)
	}
	var detail struct {
		Stack   *stacktrace.Stack `json:"stack"`
		Samples []struct {
			Stack *stacktrace.Stack `json:"stack"`
		} `json:"samples"`
	}
	get("/api/v1/issues/"+list.Issues[0].ID+"?range=24h", &detail)
	if top := detail.Stack.TopInApp(); top == nil || top.Line != 42 || top.Function != "load" || top.Source != "raise KeyError(order_id)" {
		t.Errorf("issue stack = %+v, want the latest occurrence's frames", detail.Stack)
	}
	if len(detail.Samples) != 2 || detail.Samples[0].Stack.TopInApp().Line != 42 || detail.Samples[1].Stack.TopInApp().Line != 40 {
		t.Errorf("sample stacks = %+v, want each occurrence's own frames, newest first", detail.Samples)
	}
}
