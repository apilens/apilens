//go:build integration

package query_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	v1 "github.com/authzed/authzed-go/proto/authzed/api/v1"
	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	schema "github.com/apilens/apilens/authz"
	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

// TestDetectorSettingsPermissions: everyone who can view the project lists
// its Detectors (Error burn is on until turned off); only an admin changes
// the switch, and editors, viewers and the read key are refused.
func TestDetectorSettingsPermissions(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	sdb, err := spicedb.Connect(testutil.SpiceDB(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sdb.Close() }()
	if err := spicedb.ApplySchema(ctx, sdb, schema.Schema, logger); err != nil {
		t.Fatal(err)
	}
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	admin, editor, viewer := uuid.New(), uuid.New(), uuid.New()
	for u, name := range map[uuid.UUID]string{admin: "Ada Admin", editor: "Ed Editor", viewer: "Vic Viewer"} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, u, u.String()+"@example.com", name); err != nil {
			t.Fatal(err)
		}
	}
	client := authz.New(sdb, nil, authz.Options{}, logger, nil)
	if _, err := client.WriteRelationships(ctx, seed.OrgID.String(), []*v1.RelationshipUpdate{
		touch("project", seed.ProjectID.String(), "org", "organization", seed.OrgID.String()),
		orgRoleDefault(seed.ProjectID.String(), "default_editor", seed.OrgID.String(), "member"),
		orgRoleDefault(seed.ProjectID.String(), "default_viewer", seed.OrgID.String(), "viewer"),
		touch("organization", seed.OrgID.String(), "admin", "user", admin.String()),
		touch("organization", seed.OrgID.String(), "member", "user", editor.String()),
		touch("organization", seed.OrgID.String(), "viewer", "user", viewer.String()),
	}); err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	api := srv.API()
	api.UseMiddleware(func(hctx huma.Context, next func(huma.Context)) {
		if id := hctx.Header("X-Test-User"); id != "" {
			hctx = huma.WithContext(hctx, authn.WithPrincipal(hctx.Context(), authn.Principal{Kind: authn.KindUser, UserID: uuid.MustParse(id)}))
		}
		next(hctx)
	})
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	guard := authz.NewGuard(client, authz.NewPGResolver(pool), authz.GuardOptions{}, logger)
	api.UseMiddleware(query.AuthMiddleware(api, verifier, guard))
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	firstSeen := time.Now().UTC().Truncate(time.Hour).Add(-5 * time.Hour)
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, []pipeline.RequestRow{{
		ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: firstSeen.Add(time.Minute),
		Method: "GET", Path: "/orders", RawPath: "/orders", StatusCode: 200, ResponseTimeMs: 10, Sampled: true,
	}}); err != nil {
		t.Fatal(err)
	}
	query.Register(api, query.NewService(conn, q).WithAlerts(pool, nil, nil).WithAudit(pool, audit.New(pool)), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	var learning []query.LearningApp
	call := func(method string, user uuid.UUID, body any) (int, []query.DetectorSetting) {
		t.Helper()
		var rd io.Reader
		url := ts.URL + "/api/v1/projects/shop/detectors"
		if body != nil {
			b, _ := json.Marshal(body)
			rd, url = bytes.NewReader(b), url+"/error_burn"
		}
		req, _ := http.NewRequestWithContext(ctx, method, url, rd)
		req.Header.Set("Content-Type", "application/json")
		if user != uuid.Nil {
			req.Header.Set("X-Test-User", user.String())
		} else {
			req.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var list struct {
			Detectors []query.DetectorSetting `json:"detectors"`
			Learning  []query.LearningApp     `json:"learning"`
		}
		var one query.DetectorSetting
		if resp.StatusCode == http.StatusOK {
			if method == http.MethodGet {
				_ = json.NewDecoder(resp.Body).Decode(&list)
				learning = list.Learning
			} else {
				_ = json.NewDecoder(resp.Body).Decode(&one)
				list.Detectors = []query.DetectorSetting{one}
			}
		}
		return resp.StatusCode, list.Detectors
	}
	status := func(want int, got int, what string) {
		t.Helper()
		if got != want {
			t.Fatalf("%s: status %d, want %d", what, got, want)
		}
	}

	code, list := call(http.MethodGet, viewer, nil)
	status(200, code, "viewer lists")
	if len(list) != 7 || list[0].Key != "error_burn" || list[0].Name != "Error burn" || list[1].Key != "client_error_burst" || list[2].Key != "latency_regression" || list[2].Name != "Latency regression" || list[3].Key != "new_issue" || list[4].Key != "issue_escalation" || list[5].Key != "traffic_drop" || list[6].Key != "release" || list[6].Name != "Release check" {
		t.Fatalf("detectors = %+v, want Error burn, Client error burst, Latency regression, New Issue, Issue escalation, Traffic drop and Release check", list)
	}
	for _, d := range list {
		if !d.Enabled {
			t.Fatalf("detector %s is off, want on by default", d.Key)
		}
	}
	if len(learning) != 1 || learning[0].App != "Storefront" || learning[0].Environment != "production" || !learning[0].Until.Equal(firstSeen.Add(24*time.Hour)) {
		t.Fatalf("learning = %+v, want Storefront/production until %v", learning, firstSeen.Add(24*time.Hour))
	}
	code, _ = call(http.MethodGet, uuid.Nil, nil)
	status(200, code, "read key lists")

	off := map[string]bool{"enabled": false}
	for name, user := range map[string]uuid.UUID{"editor": editor, "viewer": viewer} {
		code, _ = call(http.MethodPut, user, off)
		status(403, code, name+" turns it off")
	}
	code, _ = call(http.MethodPut, uuid.Nil, off)
	status(401, code, "read key turns it off")
	if _, list = call(http.MethodGet, admin, nil); !list[0].Enabled {
		t.Fatal("a refused change turned Error burn off")
	}

	code, one := call(http.MethodPut, admin, off)
	status(200, code, "admin turns it off")
	if one[0].Enabled {
		t.Fatalf("response = %+v, want off", one)
	}
	var stored bool
	if err := pool.QueryRow(ctx, `SELECT enabled FROM detector_settings WHERE project_id = $1`, seed.ProjectID).Scan(&stored); err != nil || stored {
		t.Fatalf("stored enabled = %v, %v", stored, err)
	}
	if _, list = call(http.MethodGet, viewer, nil); list[0].Enabled {
		t.Fatalf("detectors = %+v, want Error burn off", list)
	}
	code, _ = call(http.MethodPut, admin, map[string]bool{"enabled": true})
	status(200, code, "admin turns it on")
	if _, list = call(http.MethodGet, viewer, nil); !list[0].Enabled {
		t.Fatalf("detectors = %+v, want Error burn on again", list)
	}

	// Tuning: Sensitivity, an app override, an Exclusion and a Mute. Everyone who can view the project
	// reads them; only an admin writes them, and every write is audited.
	base := ts.URL + "/api/v1/projects/shop"
	send := func(method, path string, user uuid.UUID, body any) (int, []byte) {
		t.Helper()
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, _ := http.NewRequestWithContext(ctx, method, base+path, rd)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Test-User", user.String())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}
	app := seed.AppID.String()
	for what, w := range map[string]struct {
		method, path string
		body         any
	}{
		"sensitivity": {http.MethodPut, "/detectors/client_error_burst", map[string]any{"sensitivity": "high"}},
		"override":    {http.MethodPut, "/detectors/client_error_burst/apps/" + app, map[string]any{"enabled": nil, "sensitivity": "low"}},
		"exclusion":   {http.MethodPost, "/detectors/error_burn/exclusions", map[string]any{"kind": "status_code", "value": "503"}},
		"mute":        {http.MethodPost, "/mutes", map[string]any{"detector": "error_burn", "duration_minutes": 60}},
	} {
		for name, user := range map[string]uuid.UUID{"editor": editor, "viewer": viewer} {
			if got, _ := send(w.method, w.path, user, w.body); got != 403 {
				t.Fatalf("%s %s: status %d, want 403", name, what, got)
			}
		}
	}

	if got, body := send(http.MethodPut, "/detectors/client_error_burst", admin, map[string]any{"sensitivity": "high"}); got != 200 {
		t.Fatalf("set Sensitivity: %d %s", got, body)
	}
	if got, body := send(http.MethodPut, "/detectors/client_error_burst/apps/"+app, admin, map[string]any{"enabled": nil, "sensitivity": "low"}); got != 200 {
		t.Fatalf("override: %d %s", got, body)
	}
	got, body := send(http.MethodPost, "/detectors/error_burn/exclusions", admin, map[string]any{"kind": "endpoint", "value": "GET /orders/{id}"})
	if got != 201 {
		t.Fatalf("exclude endpoint: %d %s", got, body)
	}
	var exclusion query.DetectorExclusion
	_ = json.Unmarshal(body, &exclusion)
	if got, _ := send(http.MethodPost, "/detectors/error_burn/exclusions", admin, map[string]any{"kind": "endpoint", "value": "GET /orders/{id}"}); got != 409 {
		t.Fatalf("duplicate Exclusion: status %d, want 409", got)
	}
	if got, _ := send(http.MethodPost, "/detectors/new_issue/exclusions", admin, map[string]any{"kind": "endpoint", "value": "GET /orders"}); got != 422 {
		t.Fatalf("endpoint Exclusion of an Issue Detector: status %d, want 422", got)
	}
	if got, _ := send(http.MethodPost, "/detectors/error_burn/exclusions", admin, map[string]any{"kind": "status_code", "value": "99"}); got != 422 {
		t.Fatalf("status code 99: status %d, want 422", got)
	}
	got, body = send(http.MethodPost, "/mutes", admin, map[string]any{"detector": "error_burn", "app_id": app, "duration_minutes": 60})
	if got != 201 {
		t.Fatalf("mute: %d %s", got, body)
	}
	var mute query.Mute
	_ = json.Unmarshal(body, &mute)
	if got, _ := send(http.MethodPost, "/mutes", admin, map[string]any{"detector": "error_burn", "rule_id": uuid.NewString(), "duration_minutes": 60}); got != 422 {
		t.Fatalf("mute of a Detector and a rule: status %d, want 422", got)
	}

	got, body = send(http.MethodGet, "/detectors", viewer, nil)
	var tuned struct {
		Detectors  []query.DetectorSetting   `json:"detectors"`
		Apps       []query.DetectorApp       `json:"apps"`
		Exclusions []query.DetectorExclusion `json:"exclusions"`
		Mutes      []query.Mute              `json:"mutes"`
	}
	if err := json.Unmarshal(body, &tuned); got != 200 || err != nil {
		t.Fatalf("list: %d %s %v", got, body, err)
	}
	burst := tuned.Detectors[1]
	if burst.Sensitivity != "high" || !burst.HasSensitivity || len(burst.Apps) != 1 || burst.Apps[0].AppID != app || *burst.Apps[0].Sensitivity != "low" || burst.Apps[0].Enabled != nil {
		t.Fatalf("Client error burst = %+v, want high with a low override for the app", burst)
	}
	if tuned.Detectors[0].Sensitivity != "medium" || tuned.Detectors[0].HasSensitivity {
		t.Fatalf("Error burn = %+v, want medium without a Sensitivity", tuned.Detectors[0])
	}
	withSensitivity := map[string]bool{"client_error_burst": true, "latency_regression": true, "traffic_drop": true}
	for _, d := range tuned.Detectors {
		if d.HasSensitivity != withSensitivity[d.Key] {
			t.Errorf("%s has_sensitivity = %v, want %v", d.Key, d.HasSensitivity, withSensitivity[d.Key])
		}
	}
	if len(tuned.Apps) != 1 || tuned.Apps[0].Name != "Storefront" || len(tuned.Exclusions) != 1 || tuned.Exclusions[0].Value != "GET /orders/{id}" ||
		len(tuned.Mutes) != 1 || !tuned.Mutes[0].Active || tuned.Mutes[0].AppID == nil {
		t.Fatalf("list = %+v", tuned)
	}

	if got, _ := send(http.MethodPut, "/detectors/client_error_burst/apps/"+app, admin, map[string]any{"enabled": nil, "sensitivity": nil}); got != 200 {
		t.Fatalf("remove the override: %d", got)
	}
	if got, _ := send(http.MethodDelete, "/detectors/exclusions/"+exclusion.ID, admin, nil); got != 204 {
		t.Fatalf("delete Exclusion: %d", got)
	}
	if got, _ := send(http.MethodDelete, "/mutes/"+mute.ID, admin, nil); got != 204 {
		t.Fatalf("delete Mute: %d", got)
	}
	if got, _ := send(http.MethodDelete, "/mutes/"+mute.ID, admin, nil); got != 404 {
		t.Fatalf("delete Mute twice: %d, want 404", got)
	}
	_, body = send(http.MethodGet, "/detectors", viewer, nil)
	tuned.Exclusions, tuned.Mutes = nil, nil
	_ = json.Unmarshal(body, &tuned)
	if len(tuned.Exclusions) != 0 || len(tuned.Mutes) != 0 || len(tuned.Detectors[1].Apps) != 0 {
		t.Fatalf("after removing: %+v", tuned)
	}

	for kind, want := range map[audit.Kind]int{
		audit.DetectorSettingsUpdated: 5, audit.DetectorExclusionCreated: 1, audit.DetectorExclusionDeleted: 1, audit.MuteCreated: 1, audit.MuteDeleted: 1,
	} {
		var n int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM audit_events WHERE event = $1`, string(kind)).Scan(&n); err != nil || n != want {
			t.Errorf("%d %s audit events, %v; want %d", n, kind, err, want)
		}
	}
}
