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
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	schema "github.com/apilens/apilens/authz"
	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/alerts"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

// recordingJobs counts the notification jobs the release check enqueues.
type recordingJobs struct{ kinds []string }

func (r *recordingJobs) InsertTx(_ context.Context, _ pgx.Tx, args river.JobArgs, _ *river.InsertOpts) (*rivertype.JobInsertResult, error) {
	r.kinds = append(r.kinds, args.Kind())
	return &rivertype.JobInsertResult{}, nil
}

// TestReleaseHealthOpensOneIncident seeds two projects whose v1 served
// cleanly and whose v2 took over 20 minutes ago. In "shop" v2 answers 10% 5xx
// on the endpoint v1 served cleanly and raises a new exception: the check
// marks it faulty, opens exactly one Incident blamed on it and enqueues one
// notification; a second run opens nothing more. In "bank" v2 is as clean as
// v1: healthy, no Incident. Later, v2 in "shop" serves cleanly for an hour:
// the Alert clears with a timeline note. The health and incident detail
// operations show the verdict and the release cause.
func TestReleaseHealthOpensOneIncident(t *testing.T) {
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
	shop, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	bank, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "other", ProjectSlug: "bank", AppSlug: "ledger", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE environments SET is_production = true WHERE name = 'production'`); err != nil {
		t.Fatal(err)
	}
	q := db.New(pool)
	now := time.Now().UTC().Truncate(time.Minute).Add(30 * time.Second)
	ins := pipeline.ClickHouseInserters(conn)

	type seeded struct{ v1, v2 uuid.UUID }
	seed := func(s *bootstrap.Result, failing bool) seeded {
		t.Helper()
		app := s.AppID
		touch := func(version string, at time.Time) uuid.UUID {
			p := releases.ParseColumns(version)
			row, err := q.TouchRelease(ctx, db.TouchReleaseParams{
				ProjectID: s.ProjectID, AppID: &app, Version: version, Environment: "production", SeenAt: at, Source: releases.SourceSDK,
				SemverMajor: p.Major, SemverMinor: p.Minor, SemverPatch: p.Patch, SemverPrerelease: p.Prerelease, SemverBuild: p.Build,
			})
			if err != nil {
				t.Fatal(err)
			}
			return row.ReleaseID
		}
		out := seeded{v1: touch("v1", now.Add(-3*time.Hour))}
		touch("v1", now.Add(-25*time.Minute))
		out.v2 = touch("v2", now.Add(-20*time.Minute))
		touch("v2", now)
		adopted := now.Add(-3 * time.Hour)
		if err := q.SetReleaseStage(ctx, db.SetReleaseStageParams{ReleaseID: out.v1, Environment: "production", Stage: releases.StageAdopted, Adoption: 1, AdoptedAt: &adopted}); err != nil {
			t.Fatal(err)
		}
		var rows []pipeline.RequestRow
		var logs []pipeline.LogRow
		req := func(release string, at time.Time, code uint16) pipeline.RequestRow {
			return pipeline.RequestRow{
				ProjectID: s.ProjectID, AppID: app, Environment: "production", Timestamp: at, Method: "POST", Path: "/checkout/confirm",
				RawPath: "/checkout/confirm", StatusCode: code, ResponseTimeMs: 40, Release: release, ConsumerID: "acme",
			}
		}
		for i := range 300 { // v1: 10 a minute from 55 to 26 minutes ago, clean
			rows = append(rows, req("v1", now.Add(-55*time.Minute+time.Duration(i/10)*time.Minute), 200))
		}
		for i := range 300 { // v2: 20 a minute from 19 minutes ago, 10% 5xx when failing
			code := uint16(200)
			if failing && i%10 == 0 {
				code = 500
			}
			rows = append(rows, req("v2", now.Add(-19*time.Minute+time.Duration(i/20)*time.Minute), code))
		}
		if failing {
			for i := range 12 {
				logs = append(logs, pipeline.LogRow{
					ProjectID: s.ProjectID, AppID: app, Environment: "production", Timestamp: now.Add(-10*time.Minute + time.Duration(i)*time.Second),
					Level: "ERROR", Message: "LockTimeoutError: lock wait timeout", LoggerName: "apilens.exception", EndpointMethod: "POST",
					EndpointPath: "/checkout/confirm", StatusCode: 500, TraceID: fmt.Sprintf("%032x", i+1), Release: "v2",
					Fingerprint: "00000000000000ab", FingerprintVersion: 1,
				})
			}
		}
		if err := ins.Requests(ctx, rows); err != nil {
			t.Fatal(err)
		}
		if len(logs) > 0 {
			if err := ins.Logs(ctx, logs); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	bad := seed(&shop, true)
	good := seed(&bank, false)

	jobs := &recordingJobs{}
	run := func(at time.Time) {
		t.Helper()
		h := releases.NewHealth(pool, conn, alerts.NewReleaseIncidents(jobs), logger, releases.HealthOptions{Now: func() time.Time { return at }})
		if err := h.Run(ctx); err != nil {
			t.Fatal(err)
		}
	}
	run(now)

	type envState struct {
		health                 string
		incident, alert        *uuid.UUID
		checkedAt, healthSince *time.Time
	}
	state := func(id uuid.UUID) envState {
		t.Helper()
		var s envState
		if err := pool.QueryRow(ctx, `SELECT health, incident_id, alert_id, checked_at, health_since FROM release_environments WHERE release_id = $1`, id).
			Scan(&s.health, &s.incident, &s.alert, &s.checkedAt, &s.healthSince); err != nil {
			t.Fatal(err)
		}
		return s
	}
	count := func(sql string, args ...any) int {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, sql, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	b := state(bad.v2)
	if b.health != releases.HealthFaulty || b.incident == nil || b.alert == nil || b.checkedAt == nil {
		t.Fatalf("shop v2 = %+v, want faulty with an incident and alert", b)
	}
	var title, causeKey string
	var causeRelease *uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT title, cause_key, cause_release_id FROM incidents WHERE id = $1`, *b.incident).Scan(&title, &causeKey, &causeRelease); err != nil {
		t.Fatal(err)
	}
	if title != "Errors rose after v2 on Storefront · production" || causeRelease == nil || *causeRelease != bad.v2 || causeKey != "release:"+bad.v2.String() {
		t.Errorf("incident = %q %q %v", title, causeKey, causeRelease)
	}
	if n := count(`SELECT count(*) FROM incidents WHERE project_id = $1`, shop.ProjectID); n != 1 {
		t.Errorf("shop incidents = %d, want 1", n)
	}
	if n := count(`SELECT count(*) FROM incident_timeline WHERE incident_id = $1 AND kind = 'release_faulty'`, *b.incident); n != 1 {
		t.Errorf("release_faulty entries = %d, want 1", n)
	}
	if n := count(`SELECT count(*) FROM alert_events WHERE id = $1 AND detector = 'release' AND state = 'triggered' AND incident_id = $2`, *b.alert, *b.incident); n != 1 {
		t.Errorf("open release alerts = %d, want 1", n)
	}
	if len(jobs.kinds) != 1 || jobs.kinds[0] != (alerts.NotifyArgs{}).Kind() {
		t.Errorf("enqueued = %v, want one notification", jobs.kinds)
	}
	var reasons []releases.Reason
	var raw []byte
	if err := pool.QueryRow(ctx, `SELECT reasons FROM release_health_checks WHERE release_id = $1`, bad.v2).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &reasons); err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	for _, r := range reasons {
		kinds[r.Kind] = true
	}
	if !kinds[releases.ReasonServerErrors] || !kinds[releases.ReasonNewException] || !kinds[releases.ReasonEndpoint] {
		t.Errorf("reasons = %+v", reasons)
	}

	g := state(good.v2)
	if g.health != releases.HealthHealthy || g.incident != nil || g.alert != nil {
		t.Errorf("bank v2 = %+v, want healthy without incident", g)
	}
	if n := count(`SELECT count(*) FROM incidents WHERE project_id = $1`, bank.ProjectID); n != 0 {
		t.Errorf("bank incidents = %d, want 0", n)
	}
	// v1 has no previous release: unknown.
	if s := state(bad.v1); s.health != releases.HealthUnknown {
		t.Errorf("v1 = %s, want unknown", s.health)
	}

	// Six minutes later, still faulty: the check runs again and opens
	// nothing new; the latest check row is refreshed, not duplicated.
	run(now.Add(6 * time.Minute))
	if n := count(`SELECT count(*) FROM incidents WHERE project_id = $1`, shop.ProjectID); n != 1 {
		t.Errorf("shop incidents after a re-check = %d, want 1", n)
	}
	if n := count(`SELECT count(*) FROM release_health_checks WHERE release_id = $1`, bad.v2); n != 1 {
		t.Errorf("checks of shop v2 = %d, want 1", n)
	}
	if len(jobs.kinds) != 1 {
		t.Errorf("enqueued after a re-check = %v", jobs.kinds)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	guard := authz.NewGuard(authz.New(sdb, nil, authz.Options{}, logger, nil), authz.NewPGResolver(pool), authz.GuardOptions{}, logger)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, guard))
	query.Register(srv.API(), query.NewService(conn, q).WithAlerts(pool, nil, nil).WithReleases(pool), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	get := func(key, path string, out any) {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: %d %s", path, resp.StatusCode, body)
		}
		if err := json.Unmarshal(body, out); err != nil {
			t.Fatal(err)
		}
	}
	var health struct {
		Verdict  string                    `json:"verdict"`
		Previous *struct{ Version string } `json:"previous"`
		Reasons  []releases.Reason         `json:"reasons"`
		Evidence *releases.Evidence        `json:"evidence"`
		Incident *struct {
			Ref int32 `json:"ref"`
		} `json:"incident"`
	}
	get(shop.ReadKey, "/api/v1/releases/"+bad.v2.String()+"/health?environment=production", &health)
	if health.Verdict != "faulty" || health.Previous == nil || health.Previous.Version != "v1" || health.Incident == nil || health.Incident.Ref != 1 ||
		health.Evidence == nil || health.Evidence.Current.Metrics.Requests != 300 || len(health.Evidence.NewExceptions) != 1 || len(health.Reasons) < 3 {
		t.Errorf("health = %+v", health)
	}
	var detail struct {
		Release *struct {
			Version      string                    `json:"version"`
			MinutesAfter int                       `json:"minutes_after"`
			Requests     uint64                    `json:"requests"`
			Previous     *struct{ Version string } `json:"previous"`
			Reasons      []releases.Reason         `json:"reasons"`
		} `json:"release"`
	}
	get(shop.ReadKey, "/api/v1/projects/shop/incidents/1", &detail)
	if r := detail.Release; r == nil || r.Version != "v2" || r.MinutesAfter != 20 || r.Requests != 300 || r.Previous == nil || r.Previous.Version != "v1" || len(r.Reasons) < 3 {
		t.Errorf("incident release = %+v", detail.Release)
	}

	// An hour and a half later v2 has served cleanly for the last hour: the
	// check clears the Alert and notes it; the Incident resolves by its own
	// rules.
	later := now.Add(90 * time.Minute)
	var rows []pipeline.RequestRow
	for i := range 300 {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: shop.ProjectID, AppID: shop.AppID, Environment: "production", Timestamp: now.Add(31*time.Minute + time.Duration(i/6)*time.Minute),
			Method: "POST", Path: "/checkout/confirm", RawPath: "/checkout/confirm", StatusCode: 200, ResponseTimeMs: 40, Release: "v2",
		})
	}
	if err := ins.Requests(ctx, rows); err != nil {
		t.Fatal(err)
	}
	app := shop.AppID
	p := releases.ParseColumns("v2")
	if _, err := q.TouchRelease(ctx, db.TouchReleaseParams{ProjectID: shop.ProjectID, AppID: &app, Version: "v2", Environment: "production",
		SeenAt: later.Add(-time.Minute), Source: releases.SourceSDK, SemverPrerelease: p.Prerelease, SemverBuild: p.Build}); err != nil {
		t.Fatal(err)
	}
	run(later)
	r := state(bad.v2)
	if r.health != releases.HealthHealthy || r.alert != nil || r.incident == nil || *r.incident != *b.incident {
		t.Fatalf("shop v2 later = %+v, want healthy, alert cleared, incident kept", r)
	}
	if n := count(`SELECT count(*) FROM alert_events WHERE id = $1 AND state = 'resolved'`, *b.alert); n != 1 {
		t.Error("the release alert did not resolve")
	}
	if n := count(`SELECT count(*) FROM incident_timeline WHERE incident_id = $1 AND kind = 'release_recovered'`, *b.incident); n != 1 {
		t.Errorf("release_recovered entries = %d, want 1", n)
	}
	if n := count(`SELECT count(*) FROM release_health_checks WHERE release_id = $1`, bad.v2); n != 2 {
		t.Errorf("checks of shop v2 = %d, want 2 (faulty, then healthy)", n)
	}
}
