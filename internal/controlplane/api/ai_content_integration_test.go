//go:build integration

package api

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/testutil"
)

// The LLM content switches (P8.3): editors set the project's, owners and
// admins the organization's; the key the edge reads carries both at once
// (the change invalidates the project's keys), and each change is audited.
func TestAIContentSwitches(t *testing.T) {
	f := setupPause(t)
	// The edge verifier's own invalidation, as the api role reaches it over Valkey.
	publish := func(_ context.Context, hash string) error {
		f.verifier.Invalidate(hash)
		return nil
	}
	// Purges enqueued with a switch-off, in its transaction (the api role inserts a River job there).
	var purged []uuid.UUID
	jobs := 0
	svc := privacy.NewService(f.pool).WithAudit(audit.New(f.pool)).WithKeyInvalidation(publish).
		WithContentPurge(func(_ context.Context, tx pgx.Tx, projects []uuid.UUID) error {
			if tx == nil {
				t.Error("content purge enqueued outside the switch's transaction")
			}
			jobs++
			purged = append(purged, projects...)
			return nil
		})
	NewAIContent(svc, f.projectGuard(t), f.projectGuard(t), testutil.Logger(t)).Register(f.api)

	owner := f.user(t, "aic-owner@example.com")
	orgAdmin := f.user(t, "aic-admin@example.com")
	member := f.user(t, "aic-member@example.com")
	viewer := f.user(t, "aic-viewer@example.com")
	stranger := f.user(t, "aic-stranger@example.com")
	f.mustCreate(t, owner, "Acme", "acme")
	f.join(t, "acme", orgAdmin, "admin")
	f.join(t, "acme", member, "member")
	f.join(t, "acme", viewer, "viewer")
	shop := uuid.MustParse(f.mustCreateProject(t, owner, "acme", "Shop", "shop").ID)
	// A deleted (restorable) project of the org: its content goes with an org switch-off too.
	gone := uuid.MustParse(f.mustCreateProject(t, owner, "acme", "Old", "old-aic").ID)
	f.exec(t, `UPDATE projects SET deleted_at = now() WHERE id = $1`, gone)
	docs := uuid.MustParse(f.mustCreateProject(t, owner, "acme", "Guides", "guides-aic").ID)
	key := f.mustCreateKey(t, owner, "shop", "Install", "ingest")
	stores := func() bool {
		t.Helper()
		p, err := f.verifier.Verify(f.ctx, key.Key)
		if err != nil {
			t.Fatal(err)
		}
		return p.StoreLlmContent
	}
	projectPath, orgPath := ProjectsPath+"/shop/ai-content", OrgsPath+"/acme/ai-content"

	// On by default (the SDKs still send nothing unless turned on).
	if got := decode[ProjectAIContent](t, f.api.Get(projectPath, as(viewer))); !got.Store || !got.OrgStore || !got.Stored {
		t.Fatalf("default = %+v", got)
	}
	if !stores() {
		t.Fatal("a new project's key does not store content")
	}

	// An editor turns the project's off: the cached key follows at once.
	resp := f.api.Put(projectPath, as(member), map[string]any{"store": false})
	if got := decode[ProjectAIContent](t, resp); resp.Code != http.StatusOK || got.Store || got.Stored || !got.OrgStore {
		t.Fatalf("project off: %d %+v", resp.Code, got)
	}
	waitFor(t, func() bool { return !stores() })
	// Switched off, the content already stored is deleted too.
	if len(purged) != 1 || purged[0] != shop {
		t.Fatalf("purges after the project switch-off = %v, want [%s]", purged, shop)
	}
	if resp := f.api.Put(projectPath, as(owner), map[string]any{"store": true}); resp.Code != http.StatusOK {
		t.Fatalf("project on: %d %s", resp.Code, resp.Body)
	}
	waitFor(t, stores)
	if len(purged) != 1 {
		t.Fatalf("switching on purged: %v", purged)
	}

	// The organization's switch wins over every project's.
	expectProblem(t, "member org put", f.api.Put(orgPath, as(member), map[string]any{"store": false}), http.StatusForbidden, "forbidden")
	expectProblem(t, "viewer org put", f.api.Put(orgPath, as(viewer), map[string]any{"store": false}), http.StatusForbidden, "forbidden")
	purged, jobs = nil, 0
	resp = f.api.Put(orgPath, as(orgAdmin), map[string]any{"store": false})
	if got := decode[OrgAIContent](t, resp); resp.Code != http.StatusOK || got.Store {
		t.Fatalf("org off: %d %+v", resp.Code, got)
	}
	if got := decode[OrgAIContent](t, f.api.Get(orgPath, as(viewer))); got.Store {
		t.Fatalf("org get = %+v", got)
	}
	if got := decode[ProjectAIContent](t, f.api.Get(projectPath, as(viewer))); !got.Store || got.OrgStore || got.Stored {
		t.Fatalf("project under an org that never stores = %+v", got)
	}
	waitFor(t, func() bool { return !stores() })
	// The org switch-off purges every project of the org.
	slices.SortFunc(purged, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	want := []uuid.UUID{shop, docs, gone}
	slices.SortFunc(want, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	if !slices.Equal(purged, want) || jobs != 1 {
		t.Fatalf("purges after the org switch-off = %v in %d jobs, want %v in one (deleted projects too)", purged, jobs, want)
	}
	var epochs int
	if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM projects WHERE org_id = (SELECT org_id FROM projects WHERE id = $1) AND llm_content_epoch > 0`, shop).Scan(&epochs); err != nil || epochs != 3 {
		t.Fatalf("projects with a switch-off recorded = %d, %v; want 3", epochs, err)
	}

	// Refusals, and the audit trail: two project changes, one org change.
	expectProblem(t, "viewer put", f.api.Put(projectPath, as(viewer), map[string]any{"store": false}), http.StatusForbidden, "forbidden")
	expectProblem(t, "stranger get", f.api.Get(projectPath, as(stranger)), http.StatusNotFound, "not_found")
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'privacy_policy.updated' AND changes::text LIKE '%store_llm_content%'`); n != 2 {
		t.Fatalf("project audit events = %d, want 2", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'org.updated' AND changes::text LIKE '%store_llm_content%'`); n != 1 {
		t.Fatalf("org audit events = %d, want 1", n)
	}
	// Setting the same value again changes and records nothing.
	if resp := f.api.Put(orgPath, as(owner), map[string]any{"store": false}); resp.Code != http.StatusOK {
		t.Fatalf("org again: %d", resp.Code)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'org.updated' AND changes::text LIKE '%store_llm_content%'`); n != 1 {
		t.Fatalf("org audit events after a no-op = %d, want 1", n)
	}
}
