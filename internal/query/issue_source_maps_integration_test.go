//go:build integration

package query_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
	"github.com/apilens/apilens/internal/testutil"
)

const (
	minifiedDebugID = "85314830-023f-4cf1-a267-535f4e37bb17"
	minifiedFile    = "/app/dist/orders.min.js"
	// minifiedStack is the stack of orders.min.js (testdata of internal/sourcemaps):
	// 1:509 is the throw in loadOrder, 1:561 the call in handler.
	minifiedStack = "Error: order not found\n    at u (" + minifiedFile + ":1:509)\n    at h (" + minifiedFile + ":1:561)"
)

type mapFrame struct {
	File         string `json:"file"`
	Line         int    `json:"line"`
	Column       int    `json:"column"`
	Function     string `json:"function"`
	SourceMapped bool   `json:"source_mapped"`
	// SourceMapMissing: the frame has a Debug ID with no uploaded map.
	SourceMapMissing bool `json:"source_map_missing"`
}

// TestUploadedSourceMapMapsAnIssueStackWhenRead uploads a map through the
// endpoint, then reads the Issue: its minified frames come back as original
// file, line and function. Runtime-mapped frames are left alone, stored rows
// are not rewritten, and another project's key neither reads the map nor has
// its own Issue mapped by it.
func TestUploadedSourceMapMapsAnIssueStackWhenRead(t *testing.T) {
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
	other, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "rival", ProjectSlug: "rival-shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC().Truncate(time.Minute)
	const traceID = "4bf92f3577b34da6a3ce929d0e0e4736"
	logFor := func(seed bootstrap.Result, message string, runtimeMapped bool) pipeline.LogRow {
		file := minifiedFile
		if runtimeMapped {
			file = "/app/dist/node-mapped.min.js" // its own Issue: the Fingerprint hashes the top frame
		}
		payload := strings.ReplaceAll(strings.Replace(minifiedStack, "order not found", message, 1), minifiedFile, file)
		stack := stacktrace.Parse(payload)
		stack.AttachDebugIDs(map[string]string{file: minifiedDebugID})
		if runtimeMapped {
			stack.MarkRuntimeMapped()
		}
		return pipeline.LogRow{
			ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: now.Add(-10 * time.Minute), Level: "ERROR",
			Message: "Error: " + message, LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500,
			Payload: payload, Fingerprint: fingerprint.OfLog("Error: "+message, payload, ""), FingerprintVersion: fingerprint.Version,
			Frames: stack.JSON(), TraceID: traceID,
		}
	}
	rows := []pipeline.LogRow{
		logFor(mine, "order not found", false),
		logFor(mine, "already mapped by node", true),
		logFor(other, "order not found", false),
	}
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, rows); err != nil {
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
	ingestCfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	ingest.New(verifier, catalog.NewAppResolver(q, time.Minute), nil, ingestCfg, logger, nil).
		WithSourceMaps(sourcemaps.NewStore(conn)).Register(srv.Mux())
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	call := func(method, path, header, token, body string) (int, []byte) {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, method, ts.URL+path, strings.NewReader(body))
		r.Header.Set(header, token)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}
	issueFrames := func(seed bootstrap.Result, message string) (stored, sample []mapFrame) {
		t.Helper()
		code, body := call(http.MethodGet, "/api/v1/issues?range=24h", "Authorization", "Bearer "+seed.ReadKey, "")
		var list issueList
		if code != http.StatusOK || json.Unmarshal(body, &list) != nil {
			t.Fatalf("list: %d %s", code, body)
		}
		for _, is := range list.Issues {
			if !strings.Contains(is.Title, message) {
				continue
			}
			code, body := call(http.MethodGet, "/api/v1/issues/"+is.ID+"?range=24h", "Authorization", "Bearer "+seed.ReadKey, "")
			var detail struct {
				Stack   struct{ Exceptions []struct{ Frames []mapFrame } } `json:"stack"`
				Samples []struct {
					Stack struct{ Exceptions []struct{ Frames []mapFrame } } `json:"stack"`
				} `json:"samples"`
			}
			if code != http.StatusOK || json.Unmarshal(body, &detail) != nil || len(detail.Samples) != 1 {
				t.Fatalf("detail: %d %s", code, body)
			}
			return detail.Stack.Exceptions[0].Frames, detail.Samples[0].Stack.Exceptions[0].Frames
		}
		t.Fatalf("no Issue titled %q in %+v", message, list.Issues)
		return nil, nil
	}

	// Without an upload the frames read as the SDK sent them.
	if top, _ := issueFrames(mine, "order not found"); top[0].File != minifiedFile || top[0].SourceMapped || !top[0].SourceMapMissing {
		t.Fatalf("before upload: %+v", top)
	}

	raw, err := os.ReadFile("../sourcemaps/testdata/orders.min.js.map")
	if err != nil {
		t.Fatal(err)
	}
	if code, body := call(http.MethodPut, "/v1/sourcemaps/"+minifiedDebugID, "X-API-Key", mine.APIKey, string(raw)); code != http.StatusOK {
		t.Fatalf("upload: %d %s", code, body)
	}

	top, sample := issueFrames(mine, "order not found")
	for name, frames := range map[string][]mapFrame{"issue stack": top, "sample stack": sample} {
		want := []mapFrame{
			{File: "../orders.ts", Line: 3, Column: 11, Function: "loadOrder", SourceMapped: true},
			{File: "../orders.ts", Line: 9, Column: 3, Function: "handler", SourceMapped: true},
		}
		if len(frames) != 2 || frames[0] != want[0] || frames[1] != want[1] {
			t.Errorf("%s = %+v, want %+v", name, frames, want)
		}
	}

	// The trace's exception log carries the mapped stack, for the incident sample and the log drawer.
	code, body := call(http.MethodGet, "/api/v1/traces/"+traceID, "Authorization", "Bearer "+mine.ReadKey, "")
	var trace struct {
		Logs []struct {
			Message string                                              `json:"message"`
			Stack   *struct{ Exceptions []struct{ Frames []mapFrame } } `json:"stack"`
		} `json:"logs"`
	}
	if code != http.StatusOK || json.Unmarshal(body, &trace) != nil {
		t.Fatalf("trace: %d %s", code, body)
	}
	for _, l := range trace.Logs {
		if l.Message == "Error: order not found" && (l.Stack == nil || l.Stack.Exceptions[0].Frames[0].File != "../orders.ts") {
			t.Errorf("trace log stack = %+v, want it source-mapped", l.Stack)
		}
	}

	// A frame the runtime already mapped is not mapped again.
	if frames, _ := issueFrames(mine, "already mapped by node"); frames[0].File != "/app/dist/node-mapped.min.js" || frames[0].Line != 1 || frames[0].SourceMapped || frames[0].SourceMapMissing {
		t.Errorf("runtime-mapped frame changed: %+v", frames[0])
	}

	// Stored rows keep what arrived.
	var stored string
	if err := conn.QueryRow(ctx, `SELECT frames FROM api_logs WHERE project_id = ? AND message = 'Error: order not found'`, mine.ProjectID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stored, minifiedFile) || strings.Contains(stored, "orders.ts") {
		t.Errorf("stored frames were rewritten: %s", stored)
	}

	// Another project's key cannot read the map, and its Issue stays minified.
	if code, _ := call(http.MethodGet, "/v1/sourcemaps/"+minifiedDebugID, "X-API-Key", other.APIKey, ""); code != http.StatusNotFound {
		t.Errorf("other project's stat = %d, want 404", code)
	}
	if code, _ := call(http.MethodGet, "/v1/sourcemaps/"+minifiedDebugID, "X-API-Key", mine.APIKey, ""); code != http.StatusOK {
		t.Errorf("own stat = %d, want 200", code)
	}
	if top, _ := issueFrames(other, "order not found"); top[0].File != minifiedFile || top[0].SourceMapped {
		t.Errorf("other project's Issue was mapped by this project's map: %+v", top)
	}
	// A read key is not an upload key, and an upload lands in the key's own project.
	if code, _ := call(http.MethodPut, "/v1/sourcemaps/"+minifiedDebugID, "X-API-Key", mine.ReadKey, string(raw)); code != http.StatusForbidden {
		t.Errorf("read key upload = %d, want 403", code)
	}
	if code, body := call(http.MethodPut, "/v1/sourcemaps/"+minifiedDebugID, "X-API-Key", other.APIKey, `{"version":3,"sources":["rival.ts"],"mappings":"AAAA"}`); code != http.StatusOK {
		t.Fatalf("other upload: %d %s", code, body)
	}
	if top, _ := issueFrames(mine, "order not found"); top[0].File != "../orders.ts" {
		t.Errorf("another project's upload replaced this project's map: %+v", top)
	}

	// The next upkeep after the upload names the mapped frame as the culprit.
	later := logFor(mine, "order not found", false)
	later.Timestamp = now.Add(time.Minute)
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{later}); err != nil {
		t.Fatal(err)
	}
	ahead := func() time.Time { return now.Add(5 * time.Minute) }
	if err := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute, Now: ahead}).Run(ctx); err != nil {
		t.Fatal(err)
	}
	code, body = call(http.MethodGet, "/api/v1/issues?range=24h", "Authorization", "Bearer "+mine.ReadKey, "")
	var list issueList
	if code != http.StatusOK || json.Unmarshal(body, &list) != nil {
		t.Fatalf("list: %d %s", code, body)
	}
	for _, is := range list.Issues {
		if strings.Contains(is.Title, "order not found") && is.Culprit != "../orders.ts:loadOrder" {
			t.Errorf("culprit = %q, want the mapped frame", is.Culprit)
		}
	}
}
