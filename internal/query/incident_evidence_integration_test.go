//go:build integration

package query_test

import (
	"bytes"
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
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"

	schema "github.com/apilens/apilens/authz"
	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIncidentEvidence reads an Incident's Evidence through the API with the
// project's read key: one call returns every part of the bundle, and once the
// Incident has resolved, deleting its raw requests, traces and rollups changes
// nothing in its detail or its Evidence.
func TestIncidentEvidence(t *testing.T) {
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

	started := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	var inc db.Incident
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		alert := uuid.New()
		if _, err := tx.Exec(ctx, `INSERT INTO alert_events (id, rule_id, state, value, started_at) VALUES ($1, NULL, 'triggered', 1, $2)`, alert, started); err != nil {
			return err
		}
		var err error
		inc, err = incidents.Open(ctx, db.New(tx), incidents.Alert{
			ID: alert, Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Checkout errors"},
			ProjectID: seed.ProjectID, AppID: seed.AppID, AppName: "storefront", Environment: "production", StartedAt: started,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	var rows []pipeline.RequestRow
	var spans []pipeline.SpanRow
	for i := range 12 {
		at := started.Add(time.Duration(i+1) * time.Minute)
		r := pipeline.RequestRow{
			ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: at, Method: "POST", Path: "/upload", RawPath: "/upload",
			StatusCode: 200, ResponseTimeMs: 30, ConsumerID: fmt.Sprintf("c%d", i%3), Sampled: true, TraceID: fmt.Sprintf("%032x", i+1), SpanID: fmt.Sprintf("%016x", i+1),
		}
		if i%2 == 0 {
			r.StatusCode = 503
		}
		rows = append(rows, r)
		spans = append(spans, pipeline.SpanRow{
			ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: at, TraceID: r.TraceID, SpanID: r.SpanID,
			Name: "POST /upload", Kind: "server", DurationMs: 30, Status: "ok", Attributes: map[string]string{},
		})
	}
	inserters := pipeline.ClickHouseInserters(conn)
	if err := inserters.Requests(ctx, rows); err != nil {
		t.Fatal(err)
	}
	if err := inserters.Spans(ctx, spans); err != nil {
		t.Fatal(err)
	}

	guard := authz.NewGuard(authz.New(sdb, nil, authz.Options{}, logger, nil), authz.NewPGResolver(pool), authz.GuardOptions{}, logger)
	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, guard))
	query.Register(srv.API(), query.NewService(conn, q).WithAlerts(pool, nil, nil), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	get := func(path string) (int, []byte) {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, body
	}
	evidencePath := "/api/v1/projects/shop/incidents/1/evidence"
	var view incidents.EvidenceView
	code, body := get(evidencePath)
	if err := json.Unmarshal(body, &view); code != http.StatusOK || err != nil || view.Captured || len(view.Versions) != 0 {
		t.Fatalf("before the first capture: status %d, %s; want 200 and nothing captured", code, body)
	}
	if code, _ := get("/api/v1/projects/shop/incidents/99/evidence"); code != http.StatusNotFound {
		t.Fatalf("unknown Incident: status %d, want 404", code)
	}

	refresher := incidents.NewRefresher(pool, incidents.NewReader(conn), logger, incidents.RefreshOptions{})
	capturer := incidents.NewCapturer(pool, incidents.NewReader(conn), logger, incidents.CaptureOptions{})
	run := func() {
		t.Helper()
		if err := refresher.Run(ctx); err != nil {
			t.Fatal(err)
		}
		if err := capturer.Run(ctx); err != nil {
			t.Fatal(err)
		}
	}
	run()
	code, body = get(evidencePath)
	view = incidents.EvidenceView{}
	if err := json.Unmarshal(body, &view); code != http.StatusOK || err != nil || !view.Captured || view.Frozen {
		t.Fatalf("after the capture: status %d, %s", code, body)
	}
	var parts map[string]json.RawMessage
	if err := json.Unmarshal(body, &parts); err != nil {
		t.Fatal(err)
	}
	for _, part := range []string{"breakdowns", "samples", "curve", "affected_consumers", "issues", "window", "diagnosis", "redaction_version", "versions"} {
		if _, ok := parts[part]; !ok {
			t.Errorf("bundle has no %s: %s", part, body)
		}
	}
	if view.SchemaVersion != incidents.EvidenceSchemaVersion || view.Diagnosis == nil || view.Diagnosis.Origin.State != incidents.DiagnosisFound {
		t.Fatalf("bundle = %s, want the current schema version with a Diagnosis", body)
	}
	if len(view.Samples) != 3 || len(view.Samples[0].Trace) != 1 || view.AffectedConsumers.Count != 3 {
		t.Fatalf("bundle = %s, want 3 samples with traces and 3 Affected consumers", body)
	}
	if code, _ := get(evidencePath + "?version=2"); code != http.StatusNotFound {
		t.Fatalf("unknown version: status %d, want 404", code)
	}

	ada := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES ($1, 'ada@example.com')`, ada); err != nil {
		t.Fatal(err)
	}
	if _, err := incidents.Resolve(ctx, q, inc.ID, incidents.Actor{UserID: ada, Label: "Ada"}); err != nil {
		t.Fatal(err)
	}
	run()
	detailPath := "/api/v1/projects/shop/incidents/1"
	code, detail := get(detailPath)
	_, frozen := get(evidencePath)
	if code != http.StatusOK {
		t.Fatalf("detail: status %d, %s", code, detail)
	}
	if err := json.Unmarshal(frozen, &view); err != nil || !view.Frozen {
		t.Fatalf("after resolve: %s, want frozen", frozen)
	}

	for _, table := range []string{"api_requests", "api_spans", "api_requests_1m", "api_requests_1h"} {
		if err := conn.Exec(ctx, "TRUNCATE TABLE "+table); err != nil {
			t.Fatal(err)
		}
	}
	run()
	if _, got := get(detailPath); string(got) != string(detail) {
		t.Fatalf("detail changed after the raw data was deleted:\n%s\n%s", detail, got)
	}
	if _, got := get(evidencePath); string(got) != string(frozen) {
		t.Fatalf("evidence changed after the raw data was deleted:\n%s\n%s", frozen, got)
	}

	if _, err := pool.Exec(ctx, `INSERT INTO incident_evidence (incident_id, version, schema_version, captured_at, frozen, redaction_version, window_start, window_end, bundle, bundle_bytes)
		VALUES ($1, 2, 1, $2, true, 'p1-x', $2, $2, '{"truncated":false}', 19)`, inc.ID, started); err != nil {
		t.Fatal(err)
	}
	code, body = get(evidencePath + "?version=2")
	if code != http.StatusOK || bytes.Contains(body, []byte(`"diagnosis"`)) {
		t.Fatalf("version 1 bundle: status %d, %s; want 200 without a diagnosis", code, body)
	}

	// Incidents linked to each other: each answers its links in
	// both directions.
	payments := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, 'payments', 'Payments')`, payments, seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	var origin db.Incident
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		alert := uuid.New()
		if _, err := tx.Exec(ctx, `INSERT INTO alert_events (id, rule_id, state, value, started_at) VALUES ($1, NULL, 'triggered', 1, $2)`, alert, started); err != nil {
			return err
		}
		var err error
		origin, err = incidents.Open(ctx, db.New(tx), incidents.Alert{
			ID: alert, Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Charge errors"},
			ProjectID: seed.ProjectID, AppID: payments, AppName: "Payments", Environment: "production", StartedAt: started,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO incident_links (kind, incident_id, related_incident_id) VALUES ('origin', $1, $2)`, inc.ID, origin.ID); err != nil {
		t.Fatal(err)
	}
	linked := func(ref int) []incidents.LinkedIncident {
		t.Helper()
		code, body := get(fmt.Sprintf("/api/v1/projects/shop/incidents/%d", ref))
		var d struct {
			Linked []incidents.LinkedIncident `json:"linked_incidents"`
		}
		if err := json.Unmarshal(body, &d); code != http.StatusOK || err != nil {
			t.Fatalf("incident %d: status %d, %s", ref, code, body)
		}
		return d.Linked
	}
	if l := linked(1); len(l) != 1 || l[0].ID != origin.ID || l[0].Reference != "INC-2" || l[0].Direction != incidents.LinkToOrigin || l[0].Kind != incidents.LinkOrigin || l[0].App != "Payments" {
		t.Fatalf("the caller's linked incidents = %+v, want Payments' INC-2 as its origin", l)
	}
	if l := linked(2); len(l) != 1 || l[0].ID != inc.ID || l[0].Reference != "INC-1" || l[0].Direction != incidents.LinkAffects {
		t.Fatalf("the Origin's linked incidents = %+v, want INC-1 in its affects", l)
	}
}
