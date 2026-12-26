//go:build integration

package api

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/testutil"
)

// rumStoreSink writes browser events to ClickHouse and records the rest.
type rumStoreSink struct {
	recordingSink
	insert func(context.Context, []pipeline.RumEventRow) error
}

func (s *rumStoreSink) SubmitRumEvents(ctx context.Context, rows []pipeline.RumEventRow) error {
	return s.insert(ctx, rows)
}

// The whole path of ADR 0019: a browser key made through the API, a batch
// posted the way a page posts it, rows read back from rum_events. The key
// sends nothing else and its use records no IP.
func TestBrowserKeyEventsReachClickHouse(t *testing.T) {
	f := setupKeys(t)
	owner := f.user(t, "rum-e2e@example.com")
	f.mustCreate(t, owner, "Acme", "acme")
	p := f.mustCreateProject(t, owner, "acme", "Shop", "shop")
	web := f.insertApp(t, "shop", "web")

	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(f.ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(f.ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	sink := &rumStoreSink{insert: pipeline.ClickHouseInserters(conn).RumEvents}
	edge := ingest.New(f.verifier, catalog.NewAppResolver(db.New(f.pool), time.Minute), sink,
		config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000, RecordKeyIP: true},
		slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithKeyApps(db.New(f.pool))
	mux := http.NewServeMux()
	edge.Register(mux)

	resp := f.createKey(owner, "shop", map[string]any{
		"name": "Storefront", "scopes": []string{"rum"}, "app_ids": []string{web.String()},
		"allowed_origins": []string{"https://*.example.com"},
	})
	if resp.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", resp.Code, resp.Body)
	}
	key := decode[CreatedAPIKey](t, resp)

	session, view := uuid.New(), uuid.New()
	ts := time.Now().UTC().Add(-time.Second).Format(time.RFC3339Nano)
	ev := func(typ, id, rest string) string {
		return fmt.Sprintf(`{"type":%q,"id":%q,"timestamp":%q,"view_id":%q,"view_name":"/orders/{id}","view_path":"/orders/42?utm=1"%s}`,
			typ, id, ts, view, rest)
	}
	body := `{"sdk":"apilens-browser-sdk/0.1.0","environment":"production","session_id":"` + session.String() + `","sample_rate":0.5,"events":[` +
		strings.Join([]string{
			ev("view", "v1", `,"navigation_type":"navigate","referrer_host":"www.google.com"`),
			ev("vital", "lcp", `,"name":"LCP","value":1830.5`),
			ev("resource", "r1", `,"method":"GET","url_host":"api.example.com","url_path":"/v1/orders/42?token=secret","status_code":200,"duration_ms":84.2,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7"`),
			ev("error", "e1", `,"error_type":"TypeError","message":"x is undefined","handled":false`),
			ev("vital", "bad", `,"name":"FID","value":1`),
		}, ",") + `]}`
	post := func(path, origin, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.RemoteAddr = "203.0.113.9:4711"
		req.Header.Set("Content-Type", "text/plain;charset=UTF-8")
		req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	if rec := post("/v1/rum?key="+key.Key, "https://evil.test", body); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "origin_not_allowed") {
		t.Fatalf("other origin: %d %s", rec.Code, rec.Body)
	}
	rec := post("/v1/rum?key="+key.Key, "https://shop.example.com", body)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"accepted":4`) || !strings.Contains(rec.Body.String(), `"invalid":1`) ||
		rec.Header().Get("Access-Control-Allow-Origin") != "https://shop.example.com" {
		t.Fatalf("post: %d %s %v", rec.Code, rec.Body, rec.Header())
	}

	type stored struct {
		Type, EventID, ViewPath, URLPath, TraceID, Browser, Version, OS, Device, Origin string
		App                                                                             uuid.UUID
		Weight                                                                          float64
	}
	rows, err := conn.Query(f.ctx, `SELECT type, event_id, view_path, url_path, trace_id, browser_name, browser_version, os_name,
		device_type, origin, app_id, sampling_weight FROM rum_events WHERE project_id = ? AND session_id = ? ORDER BY event_id`,
		uuid.MustParse(p.ID), session)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	got := map[string]stored{}
	for rows.Next() {
		var s stored
		if err := rows.Scan(&s.Type, &s.EventID, &s.ViewPath, &s.URLPath, &s.TraceID, &s.Browser, &s.Version, &s.OS, &s.Device,
			&s.Origin, &s.App, &s.Weight); err != nil {
			t.Fatal(err)
		}
		got[s.EventID] = s
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(got) != 4 {
		t.Fatalf("stored %d rows: %+v", len(got), got)
	}
	for id, s := range got {
		if s.App != web || s.ViewPath != "/orders/42" || s.Browser != "Chrome" || s.Version != "131" || s.OS != "macOS" ||
			s.Device != "desktop" || s.Origin != "https://shop.example.com" || s.Weight != 2 {
			t.Errorf("%s = %+v", id, s)
		}
	}
	if r := got["r1"]; r.Type != "resource" || r.URLPath != "/v1/orders/42" || r.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" {
		t.Errorf("resource = %+v", r)
	}

	// The key's use is recorded without the visitor's IP, even where server keys record theirs.
	deadline := time.Now().Add(5 * time.Second)
	for {
		var used *time.Time
		var ip, sdk *string
		if err := f.pool.QueryRow(f.ctx, `SELECT last_used_at, host(last_used_ip), last_used_sdk FROM api_keys WHERE id = $1`, key.ID).
			Scan(&used, &ip, &sdk); err != nil {
			t.Fatal(err)
		}
		if used != nil {
			if ip != nil || sdk == nil || *sdk != "browser" {
				t.Fatalf("last use = ip %v sdk %v", ip, sdk)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("last_used_at never recorded")
		}
		time.Sleep(25 * time.Millisecond)
	}

	// The browser key sends nothing else, and a server key sends no browser events.
	reqBody := `{"requests":[{"timestamp":"` + ts + `","method":"GET","path":"/x","status_code":200}]}`
	srv := httptest.NewRequest(http.MethodPost, "/v1/requests", strings.NewReader(reqBody))
	srv.Header.Set("Content-Type", "application/json")
	srv.Header.Set("X-API-Key", key.Key)
	srvRec := httptest.NewRecorder()
	mux.ServeHTTP(srvRec, srv)
	if srvRec.Code != http.StatusForbidden {
		t.Fatalf("browser key on /v1/requests: %d %s", srvRec.Code, srvRec.Body)
	}
	server := f.mustCreateKey(t, owner, "shop", "Server", "ingest")
	if rec := post("/v1/rum?key="+server.Key, "https://shop.example.com", body); rec.Code != http.StatusForbidden {
		t.Fatalf("server key on /v1/rum: %d %s", rec.Code, rec.Body)
	}
}
