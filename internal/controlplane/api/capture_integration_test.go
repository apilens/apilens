//go:build integration

package api

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/capture"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/testutil"
)

func capturePolicyPath(app uuid.UUID) string {
	return strings.Replace(CapturePolicyPath, "{id}", app.String(), 1)
}

func TestCapturePolicy(t *testing.T) {
	f := setupProjects(t)
	guard := authz.NewGuard(f.authz, authz.NewPGResolver(f.pool), authz.GuardOptions{}, testutil.Logger(t))
	NewCapturePolicies(capture.NewService(f.pool, audit.New(f.pool)), guard, testutil.Logger(t)).Register(f.api)

	users := map[string]uuid.UUID{}
	for _, role := range []string{"owner", "admin", "member", "viewer", "stranger"} {
		users[role] = f.user(t, "cp-"+role+"@example.com")
	}
	f.mustCreate(t, users["owner"], "Acme", "acme")
	f.join(t, "acme", users["admin"], "admin")
	f.join(t, "acme", users["member"], "member")
	f.join(t, "acme", users["viewer"], "viewer")
	f.mustCreate(t, users["stranger"], "Elsewhere", "elsewhere")
	p := f.mustCreateProject(t, users["owner"], "acme", "Shop", "shop")
	projectID := uuid.MustParse(p.ID)
	var appID uuid.UUID
	if err := f.pool.QueryRow(f.ctx, `SELECT id FROM apps WHERE project_id = $1 AND slug = 'shop'`, projectID).Scan(&appID); err != nil {
		t.Fatal(err)
	}
	path := capturePolicyPath(appID)

	// No row: capture everything, never saved.
	resp := f.api.Get(path, as(users["viewer"]))
	if resp.Code != http.StatusOK {
		t.Fatalf("get: %d %s", resp.Code, resp.Body)
	}
	got := decode[CapturePolicy](t, resp)
	if got.AppID != appID.String() || got.App != "shop" || got.Project != "shop" || !got.Enabled || got.SampleRate != 1 ||
		!got.CaptureHeaders || !got.CaptureRequestBody || !got.CaptureResponseBody ||
		got.MaxPayloadBytes != nil || got.UpdatedAt != nil || got.UpdatedBy != nil ||
		got.DefaultMaxPayloadBytes != capture.DefaultMaxPayloadBytes || got.MaxPayloadBytesLimit != capture.DefaultMaxPayloadBytesLimit ||
		!got.KeepSlowTraces || got.SlowTraceMs != nil {
		t.Fatalf("default = %+v", got)
	}
	if !strings.Contains(resp.Body.String(), `"slow_trace_ms":null`) {
		t.Fatalf("an unset slow_trace_ms must read null: %s", resp.Body)
	}

	// Authorization by role (SpiceDB): viewers and up read, only owners and
	// admins (project#manage_capture) write, strangers never learn the app
	// exists.
	body := map[string]any{
		"enabled": true, "sample_rate": 0.25, "capture_headers": true,
		"capture_request_body": false, "capture_response_body": true, "max_payload_bytes": 4096,
	}
	const (
		ok   = http.StatusOK
		deny = http.StatusForbidden
		hide = http.StatusNotFound
	)
	for _, c := range []struct {
		role     string
		get, put int
	}{
		{"owner", ok, ok}, {"admin", ok, ok}, {"member", ok, deny}, {"viewer", ok, deny}, {"stranger", hide, hide},
	} {
		if resp := f.api.Get(path, as(users[c.role])); resp.Code != c.get {
			t.Errorf("%s get: %d %s, want %d", c.role, resp.Code, resp.Body, c.get)
		}
		if resp := f.api.Put(path, as(users[c.role]), body); resp.Code != c.put {
			t.Errorf("%s put: %d %s, want %d", c.role, resp.Code, resp.Body, c.put)
		}
	}

	// The admin saved last.
	got = decode[CapturePolicy](t, f.api.Get(path, as(users["member"])))
	if !got.Enabled || got.SampleRate != 0.25 || !got.CaptureHeaders || got.CaptureRequestBody || !got.CaptureResponseBody ||
		got.MaxPayloadBytes == nil || *got.MaxPayloadBytes != 4096 || got.UpdatedAt == nil ||
		got.UpdatedBy == nil || *got.UpdatedBy != users["admin"].String() {
		t.Fatalf("saved = %+v", got)
	}
	if n := f.count(t, `SELECT count(*) FROM capture_policies WHERE app_id = $1`, appID); n != 1 {
		t.Fatalf("rows = %d, want 1", n)
	}

	// Every change is audited with the new values.
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'capture_policy.updated' AND metadata->>'app_id' = $1`, appID.String()); n != 2 {
		t.Fatalf("audit events = %d, want 2", n)
	}
	var actor uuid.UUID
	var rate float64
	if err := f.pool.QueryRow(f.ctx, `SELECT actor_user_id, (metadata->>'sample_rate')::float8 FROM audit_events
		WHERE event = 'capture_policy.updated' ORDER BY id DESC LIMIT 1`).Scan(&actor, &rate); err != nil {
		t.Fatal(err)
	}
	if actor != users["admin"] || rate != 0.25 {
		t.Fatalf("audit = %s %v", actor, rate)
	}

	// Disabling capture and dropping the cap.
	resp = f.api.Put(path, as(users["owner"]), map[string]any{
		"enabled": false, "sample_rate": 0, "capture_headers": false,
		"capture_request_body": false, "capture_response_body": false, "max_payload_bytes": nil,
	})
	if resp.Code != http.StatusOK {
		t.Fatalf("disable: %d %s", resp.Code, resp.Body)
	}
	if got := decode[CapturePolicy](t, resp); got.Enabled || got.SampleRate != 0 || got.MaxPayloadBytes != nil {
		t.Fatalf("disabled = %+v", got)
	}

	// The heartbeat resolver serves the stored row.
	pol, err := capture.NewResolver(db.New(f.pool), time.Minute).Policy(f.ctx, appID)
	if err != nil {
		t.Fatal(err)
	}
	if pol.Enabled || pol.SampleRate != 0 || pol.CaptureHeaders || pol.MaxPayloadBytes != nil {
		t.Fatalf("resolver = %+v", pol)
	}

	// Runtime resources (M7): a PUT that names them narrows sampling; one
	// that leaves them out (an older UI) keeps what is stored.
	if d := decode[CapturePolicy](t, f.api.Get(path, as(users["viewer"]))); !d.Resources.Enabled || d.Resources.MinIntervalS != 15 ||
		len(d.Resources.DisabledCollectors) != 0 {
		t.Fatalf("default resources = %+v", d.Resources)
	}
	resp = f.api.Put(path, as(users["owner"]), map[string]any{
		"enabled": true, "sample_rate": 1, "capture_headers": true, "capture_request_body": true, "capture_response_body": true,
		"resources": map[string]any{"enabled": true, "min_interval_s": 60, "disabled_collectors": []string{"processes", "process.pss"}},
	})
	if resp.Code != http.StatusOK {
		t.Fatalf("resources put: %d %s", resp.Code, resp.Body)
	}
	resp = f.api.Put(path, as(users["owner"]), map[string]any{
		"enabled": true, "sample_rate": 0.5, "capture_headers": true, "capture_request_body": true, "capture_response_body": true,
	})
	if got := decode[CapturePolicy](t, resp); got.SampleRate != 0.5 || got.Resources.MinIntervalS != 60 ||
		strings.Join(got.Resources.DisabledCollectors, ",") != "process.pss,processes" {
		t.Fatalf("resources after a put without them = %+v", got.Resources)
	}
	pol, err = capture.NewResolver(db.New(f.pool), time.Minute).Policy(f.ctx, appID)
	if err != nil || pol.Resources.MinIntervalS != 60 || strings.Join(pol.Resources.Disabled.Names(), ",") != "process.pss,processes" {
		t.Fatalf("resolver resources = %+v, %v", pol.Resources, err)
	}
	for name, res := range map[string]map[string]any{
		"interval too short": {"enabled": true, "min_interval_s": 5, "disabled_collectors": []string{}},
		"unknown collector":  {"enabled": true, "min_interval_s": 15, "disabled_collectors": []string{"cmdline"}},
	} {
		if resp := f.api.Put(path, as(users["owner"]), map[string]any{
			"enabled": true, "sample_rate": 1, "capture_headers": true, "capture_request_body": true, "capture_response_body": true, "resources": res,
		}); resp.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d %s", name, resp.Code, resp.Body)
		}
	}

	// Slow traces (ADR 0018). Every PUT above left the two fields out, as
	// a client older than them does: slow keeping must still be on.
	base := func(extra map[string]any) map[string]any {
		b := map[string]any{"enabled": true, "sample_rate": 1, "capture_headers": true, "capture_request_body": true, "capture_response_body": true}
		for k, v := range extra {
			b[k] = v
		}
		return b
	}
	slow := func(name string, extra map[string]any) CapturePolicy {
		t.Helper()
		resp := f.api.Put(path, as(users["owner"]), base(extra))
		if resp.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", name, resp.Code, resp.Body)
		}
		return decode[CapturePolicy](t, resp)
	}
	wantSlow := func(name string, got CapturePolicy, keep bool, ms int) {
		t.Helper()
		if got.KeepSlowTraces != keep || (ms == 0) != (got.SlowTraceMs == nil) || (ms != 0 && *got.SlowTraceMs != ms) {
			t.Fatalf("%s: keep_slow_traces = %v, slow_trace_ms = %v", name, got.KeepSlowTraces, got.SlowTraceMs)
		}
	}
	wantSlow("after puts without the fields", decode[CapturePolicy](t, f.api.Get(path, as(users["viewer"]))), true, 0)
	wantSlow("raise the threshold", slow("raise", map[string]any{"keep_slow_traces": true, "slow_trace_ms": 5000}), true, 5000)
	wantSlow("turn off", slow("off", map[string]any{"keep_slow_traces": false, "slow_trace_ms": 5000}), false, 5000)
	// An older client saves the rest: the switch stays off and the threshold
	// stays, it does not silently go back on (or off, see above).
	got = slow("older client", map[string]any{"sample_rate": 0.5})
	wantSlow("older client", got, false, 5000)
	if got.SampleRate != 0.5 || got.Resources.MinIntervalS != 60 {
		t.Fatalf("older client put = %+v", got)
	}
	pol, err = capture.NewResolver(db.New(f.pool), time.Minute).Policy(f.ctx, appID)
	if err != nil || pol.KeepSlowTraces || pol.SlowTraceMs == nil || *pol.SlowTraceMs != 5000 {
		t.Fatalf("resolver slow traces = %+v, %v", pol, err)
	}
	// Only the threshold: the stored switch is kept.
	wantSlow("threshold alone", slow("threshold alone", map[string]any{"slow_trace_ms": 600000}), false, 600000)
	// The switch without a threshold, or with null, clears the threshold.
	wantSlow("switch alone", slow("switch alone", map[string]any{"keep_slow_traces": true}), true, 0)
	wantSlow("lower bound", slow("lower bound", map[string]any{"keep_slow_traces": true, "slow_trace_ms": 1000}), true, 1000)
	wantSlow("null threshold", slow("null threshold", map[string]any{"keep_slow_traces": true, "slow_trace_ms": nil}), true, 0)
	// The audit trail records the change.
	var prevMs, nextMs *int
	if err := f.pool.QueryRow(f.ctx, `SELECT (changes->'previous'->>'slow_trace_ms')::int, (changes->'next'->>'slow_trace_ms')::int
		FROM audit_events WHERE event = 'capture_policy.updated' ORDER BY id DESC LIMIT 1`).Scan(&prevMs, &nextMs); err != nil {
		t.Fatal(err)
	}
	if prevMs == nil || *prevMs != 1000 || nextMs != nil {
		t.Fatalf("audit slow_trace_ms = %v -> %v", prevMs, nextMs)
	}
	for _, ms := range []int{0, 999, 600001} {
		if resp := f.api.Put(path, as(users["owner"]), base(map[string]any{"keep_slow_traces": true, "slow_trace_ms": ms})); resp.Code != http.StatusUnprocessableEntity {
			t.Errorf("slow_trace_ms %d: %d %s", ms, resp.Code, resp.Body)
		}
	}
	wantSlow("after refusals", decode[CapturePolicy](t, f.api.Get(path, as(users["viewer"]))), true, 0)

	// Refusals.
	expectProblem(t, "too precise", f.api.Put(path, as(users["owner"]), map[string]any{
		"enabled": true, "sample_rate": 0.12345, "capture_headers": true, "capture_request_body": true, "capture_response_body": true,
	}), http.StatusBadRequest, "invalid_request")
	if resp := f.api.Put(path, as(users["owner"]), map[string]any{
		"enabled": true, "sample_rate": 1.5, "capture_headers": true, "capture_request_body": true, "capture_response_body": true,
	}); resp.Code != http.StatusUnprocessableEntity {
		t.Errorf("sample_rate 1.5: %d %s", resp.Code, resp.Body)
	}
	// Above the server's ceiling (1 MiB by default): refused by the service,
	// not by a fixed schema maximum, so operators can raise it.
	expectProblem(t, "over the limit", f.api.Put(path, as(users["owner"]), map[string]any{
		"enabled": true, "sample_rate": 1, "capture_headers": true, "capture_request_body": true, "capture_response_body": true,
		"max_payload_bytes": capture.DefaultMaxPayloadBytesLimit + 1,
	}), http.StatusBadRequest, "invalid_request")
	if resp := f.api.Put(path, as(users["owner"]), map[string]any{"enabled": true}); resp.Code != http.StatusUnprocessableEntity {
		t.Errorf("partial body: %d %s", resp.Code, resp.Body)
	}
	expectProblem(t, "unknown app", f.api.Get(capturePolicyPath(uuid.New()), as(users["owner"])), http.StatusNotFound, "not_found")
	if resp := f.api.Get(path); resp.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous: %d", resp.Code)
	}

	// Metadata: empty until the SDKs report, then the latest report per
	// environment with the config as sent; viewers read, strangers never
	// learn the app exists.
	metaPath := strings.Replace(AppMetadataPath, "{id}", appID.String(), 1)
	if got := decode[AppReports](t, f.api.Get(metaPath, as(users["viewer"]))); got.AppID != appID.String() || len(got.Environments) != 0 {
		t.Fatalf("no metadata = %+v", got)
	}
	for _, env := range []string{"staging", "production"} {
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO app_metadata (app_id, environment, project_id, framework, sdk_version, config)
			VALUES ($1, $2, $3, 'fastapi', '0.6.0', '{"sample_rate": 0.5, "capture_headers": false}')`, appID, env, projectID); err != nil {
			t.Fatal(err)
		}
	}
	resp = f.api.Get(metaPath, as(users["viewer"]))
	if resp.Code != http.StatusOK {
		t.Fatalf("metadata: %d %s", resp.Code, resp.Body)
	}
	meta := decode[AppReports](t, resp)
	if len(meta.Environments) != 2 || meta.Environments[0].Environment != "production" || meta.Environments[1].Environment != "staging" ||
		meta.Environments[0].Framework != "fastapi" || meta.Environments[0].SdkVersion != "0.6.0" ||
		meta.Environments[0].Config["sample_rate"] != 0.5 || meta.Environments[0].Config["capture_headers"] != false {
		t.Fatalf("metadata = %+v", meta)
	}
	expectProblem(t, "metadata stranger", f.api.Get(metaPath, as(users["stranger"])), http.StatusNotFound, "not_found")

	// A deleted app is gone.
	if _, err := f.pool.Exec(f.ctx, `UPDATE apps SET deleted_at = now() WHERE id = $1`, appID); err != nil {
		t.Fatal(err)
	}
	expectProblem(t, "deleted app", f.api.Get(path, as(users["owner"])), http.StatusNotFound, "not_found")
	expectProblem(t, "deleted app metadata", f.api.Get(metaPath, as(users["owner"])), http.StatusNotFound, "not_found")
}
