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

// TestIssueQueryReturnsRuntimeMappedFrames reads an Issue whose exception came
// from Node with source maps on: its frames stay flagged so nothing maps them again.
func TestIssueQueryReturnsRuntimeMappedFrames(t *testing.T) {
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
	payload := "Error: boom\n    at loadOrder (/app/src/orders.ts:42:11)"
	stack := stacktrace.Parse(payload)
	stack.MarkRuntimeMapped()
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{{
		ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: now.Add(-10 * time.Minute), Level: "ERROR", Message: "Error: boom",
		LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500,
		Payload: payload, Fingerprint: fingerprint.OfLog("Error: boom", payload, ""), FingerprintVersion: fingerprint.Version,
		Frames: stack.JSON(),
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
	if top := detail.Stack.TopInApp(); top == nil || !top.RuntimeMapped || top.File != "/app/src/orders.ts" {
		t.Errorf("issue stack = %+v, want runtime-mapped frames", detail.Stack)
	}
	if len(detail.Samples) != 1 || !detail.Samples[0].Stack.TopInApp().RuntimeMapped {
		t.Errorf("sample stacks = %+v, want runtime-mapped frames", detail.Samples)
	}
}
