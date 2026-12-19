//go:build integration

package api

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/logpolicy"
	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/testutil"
)

func TestLogPolicy(t *testing.T) {
	f := setupProjects(t)
	guard := authz.NewGuard(f.authz, authz.NewPGResolver(f.pool), authz.GuardOptions{}, testutil.Logger(t))
	NewLogPolicies(logpolicy.NewService(f.pool, audit.New(f.pool)), guard, testutil.Logger(t)).Register(f.api)

	users := map[string]uuid.UUID{}
	for _, role := range []string{"owner", "admin", "member", "viewer", "stranger"} {
		users[role] = f.user(t, "lp-"+role+"@example.com")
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
	path := strings.Replace(LogPolicyPath, "{id}", appID.String(), 1)

	// No row: every line is stored, never saved.
	resp := f.api.Get(path, as(users["viewer"]))
	if resp.Code != http.StatusOK {
		t.Fatalf("get: %d %s", resp.Code, resp.Body)
	}
	if got := decode[LogPolicy](t, resp); got.AppID != appID.String() || got.App != "shop" || got.MinLevel != "" || got.UpdatedAt != nil || got.UpdatedBy != nil {
		t.Fatalf("default = %+v", got)
	}

	// Viewers and up read; only owners and admins write; strangers learn nothing.
	body := map[string]any{"min_level": "WARNING"}
	for _, c := range []struct {
		role     string
		get, put int
	}{
		{"owner", http.StatusOK, http.StatusOK}, {"admin", http.StatusOK, http.StatusOK},
		{"member", http.StatusOK, http.StatusForbidden}, {"viewer", http.StatusOK, http.StatusForbidden},
		{"stranger", http.StatusNotFound, http.StatusNotFound},
	} {
		if resp := f.api.Get(path, as(users[c.role])); resp.Code != c.get {
			t.Errorf("%s get: %d %s, want %d", c.role, resp.Code, resp.Body, c.get)
		}
		if resp := f.api.Put(path, as(users[c.role]), body); resp.Code != c.put {
			t.Errorf("%s put: %d %s, want %d", c.role, resp.Code, resp.Body, c.put)
		}
	}
	got := decode[LogPolicy](t, f.api.Get(path, as(users["member"])))
	if got.MinLevel != "WARNING" || got.UpdatedAt == nil || got.UpdatedBy == nil || *got.UpdatedBy != users["admin"].String() {
		t.Fatalf("saved = %+v", got)
	}

	// A minimum above ERROR is refused and leaves the policy as it was.
	for _, level := range []string{"CRITICAL", "FATAL", "warning"} {
		resp := f.api.Put(path, as(users["owner"]), map[string]any{"min_level": level})
		if resp.Code != http.StatusBadRequest && resp.Code != http.StatusUnprocessableEntity {
			t.Errorf("min_level %q: %d %s, want a validation error", level, resp.Code, resp.Body)
		}
	}
	if got := decode[LogPolicy](t, f.api.Get(path, as(users["owner"]))); got.MinLevel != "WARNING" {
		t.Fatalf("refused put changed the policy: %+v", got)
	}

	// Every save is audited with the old and new minimum.
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'log_policy.updated' AND metadata->>'app_id' = $1`, appID.String()); n != 2 {
		t.Fatalf("audit events = %d, want 2", n)
	}

	// The ingest resolver serves the stored minimum, and clearing it stores everything again.
	r := privacy.NewResolver(db.New(f.pool), time.Minute)
	if pol, err := r.LogPolicy(f.ctx, projectID, appID); err != nil || pol.MinLevel != "WARNING" {
		t.Fatalf("resolver = %+v, %v", pol, err)
	}
	if resp := f.api.Put(path, as(users["owner"]), map[string]any{"min_level": ""}); resp.Code != http.StatusOK {
		t.Fatalf("clear: %d %s", resp.Code, resp.Body)
	}
	if pol, err := privacy.NewResolver(db.New(f.pool), time.Minute).LogPolicy(f.ctx, projectID, appID); err != nil || pol.MinLevel != "" {
		t.Fatalf("resolver after clear = %+v, %v", pol, err)
	}

	// Drop rules are stored with the policy, served back, compiled by the resolver, and replaced as a list.
	rules := []map[string]any{
		{"kind": "logger", "pattern": "urllib3"},
		{"kind": "message_glob", "pattern": "health check *", "max_level": "INFO"},
	}
	resp = f.api.Put(path, as(users["owner"]), map[string]any{"min_level": "", "drops": rules})
	if resp.Code != http.StatusOK {
		t.Fatalf("put rules: %d %s", resp.Code, resp.Body)
	}
	if got := decode[LogPolicy](t, f.api.Get(path, as(users["viewer"]))); len(got.Drops) != 2 || got.Drops[1].MaxLevel != "INFO" || got.Drops[0].Pattern != "urllib3" {
		t.Fatalf("rules = %+v", got.Drops)
	}
	pol, err := privacy.NewResolver(db.New(f.pool), time.Minute).LogPolicy(f.ctx, projectID, appID)
	if err != nil || !pol.Drops("INFO", "urllib3.connectionpool", "x") || !pol.Drops("INFO", "app", "health check /ping") || pol.Drops("ERROR", "urllib3", "x") {
		t.Fatalf("resolver rules = %+v, %v", pol, err)
	}

	// A rule scoped to ERROR or above, an empty or unknown rule, or 51 rules are refused and change nothing.
	tooMany := make([]map[string]any, 51)
	for i := range tooMany {
		tooMany[i] = map[string]any{"kind": "logger", "pattern": "x"}
	}
	for name, bad := range map[string][]map[string]any{
		"error scope":    {{"kind": "logger", "pattern": "x", "max_level": "ERROR"}},
		"critical scope": {{"kind": "logger", "pattern": "x", "max_level": "CRITICAL"}},
		"empty pattern":  {{"kind": "logger", "pattern": " "}},
		"unknown kind":   {{"kind": "regex", "pattern": "x"}},
		"51 rules":       tooMany,
	} {
		resp := f.api.Put(path, as(users["owner"]), map[string]any{"drops": bad})
		if resp.Code != http.StatusBadRequest && resp.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d %s, want a validation error", name, resp.Code, resp.Body)
		}
	}
	if got := decode[LogPolicy](t, f.api.Get(path, as(users["owner"]))); len(got.Drops) != 2 {
		t.Fatalf("refused put changed the rules: %+v", got.Drops)
	}

	// Removing every rule is a PUT of an empty list.
	if resp := f.api.Put(path, as(users["owner"]), map[string]any{"min_level": "", "drops": []map[string]any{}}); resp.Code != http.StatusOK {
		t.Fatalf("remove rules: %d %s", resp.Code, resp.Body)
	}
	if got := decode[LogPolicy](t, f.api.Get(path, as(users["owner"]))); len(got.Drops) != 0 {
		t.Fatalf("rules after removal = %+v", got.Drops)
	}
}
