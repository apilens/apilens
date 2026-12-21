//go:build integration

package github

import (
	"context"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/testutil"
)

// TestFetcherFillsCommitsCIDidNotSend: a release with a head and previous
// head but no commits gets its range from GitHub's compare; a failing range
// waits and is retried; a range GitHub does not know is given up on.
func TestFetcherFillsCommitsCIDidNotSend(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	f, srv := newFake(t)
	fail := true
	f.mux.HandleFunc("GET /repos/acme/shop/compare/{rng}", func(w http.ResponseWriter, r *http.Request) {
		switch r.PathValue("rng") {
		case "aaa0001...ccc0001":
			if fail {
				http.Error(w, `{"message":"server error"}`, http.StatusBadGateway)
				return
			}
			_, _ = io.WriteString(w, `{"total_commits": 1, "commits": [{"sha": "ccc0001", "commit": {"message": "fix", "author": {"name": "dana", "email": "d@example.com", "date": "2026-12-14T02:41:00Z"}}}]}`)
		default:
			http.NotFound(w, r)
		}
	})
	f.mux.HandleFunc("GET /repos/acme/shop/commits/ccc0001", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"sha": "ccc0001", "files": [{"filename": "inventory/reserve.py", "status": "modified"}]}`)
	})
	app := newTestApp(t, srv)
	now := time.Now().UTC()
	release := func(version, head, prev string) uuid.UUID {
		var id uuid.UUID
		if err := pool.QueryRow(ctx, `
			INSERT INTO releases (project_id, app_id, version, commit, previous_commit, first_seen, last_seen, source)
			VALUES ($1, $2, $3, $4, $5, $6, $6, 'deploy') RETURNING id`, seed.ProjectID, seed.AppID, version, head, prev, now).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	good := release("v2", "ccc0001", "aaa0001")
	unknown := release("v3", "zzz0001", "yyy0001")
	release("v1", "ccc0001", "") // no range: never fetched

	fetcher := NewFetcher(app, pool, testutil.Logger(t))
	fetcher.now = func() time.Time { return now }
	// Without a connection nothing is fetched.
	if err := fetcher.Run(ctx); err != nil {
		t.Fatal(err)
	}
	var n int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM release_commit_fetches`).Scan(&n)
	if n != 0 {
		t.Fatalf("fetched %d releases without a connection", n)
	}
	if _, err := SaveConnection(ctx, pool, Connection{ProjectID: seed.ProjectID, InstallationID: 7, Owner: "acme", Repo: "shop"}); err != nil {
		t.Fatal(err)
	}
	type state struct {
		Attempts int
		Done     bool
	}
	stateOf := func(id uuid.UUID) state {
		var s state
		_ = pool.QueryRow(ctx, `SELECT attempts, done FROM release_commit_fetches WHERE release_id = $1`, id).Scan(&s.Attempts, &s.Done)
		return s
	}
	if err := fetcher.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if s := stateOf(good); s != (state{1, false}) {
		t.Fatalf("after a failing compare: %+v, want one attempt, not done", s)
	}
	if s := stateOf(unknown); s != (state{1, true}) {
		t.Fatalf("a range GitHub does not know: %+v, want done", s)
	}
	// Not before the backoff.
	fail = false
	if err := fetcher.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if s := stateOf(good); s.Attempts != 1 {
		t.Fatalf("retried before the backoff: %+v", s)
	}
	fetcher.now = func() time.Time { return now.Add(time.Hour) }
	if err := fetcher.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if s := stateOf(good); !s.Done {
		t.Fatalf("after the backoff: %+v, want done", s)
	}
	var lastErr string
	_ = pool.QueryRow(ctx, `SELECT last_error FROM release_commit_fetches WHERE release_id = $1`, good).Scan(&lastErr)
	if lastErr != "" {
		t.Fatalf("done with error %q", lastErr)
	}
	var sha, files string
	var count int
	if err := pool.QueryRow(ctx, `SELECT c.sha, c.files::text, r.commit_count FROM release_commits c JOIN releases r ON r.id = c.release_id WHERE c.release_id = $1`, good).
		Scan(&sha, &files, &count); err != nil {
		t.Fatal(err)
	}
	if sha != "ccc0001" || count != 1 || files != `[{"path": "inventory/reserve.py", "change": "M"}]` {
		t.Fatalf("stored %s %s (count %d)", sha, files, count)
	}
}
