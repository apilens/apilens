//go:build integration

package suspects_test

import (
	"context"
	"crypto/rand"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/identity/keys"
	"github.com/apilens/apilens/internal/repoconn"
	"github.com/apilens/apilens/internal/repoconn/gitlabfake"
	"github.com/apilens/apilens/internal/suspects"
	"github.com/apilens/apilens/internal/testutil"
)

// glProject is a project in a nested group, as GitLab allows.
const glProject = "acme/backend/shop"

// newGitLabFixture is newFixture over a fake GitLab: the organization
// connected its OAuth application and the app picked acme/backend/shop.
func newGitLabFixture(t *testing.T) (*fixture, *gitlabfake.Server) {
	t.Helper()
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	kek := make([]byte, keys.KEKSize)
	_, _ = rand.Read(kek)
	sealer, err := keys.NewSealer(kek)
	if err != nil {
		t.Fatal(err)
	}
	gl := gitlabfake.New(t)
	f := &fixture{ctx: ctx, pool: pool, seed: seed, now: time.Now().UTC().Truncate(time.Second), user: uuid.New()}
	gl.Now = func() time.Time { return f.now }
	gl.AddProject(gitlabfake.Project{Path: glProject, Private: true})
	f.svc = repoconn.New(pool, sealer, audit.New(pool), testutil.Logger(t), repoconn.Options{Now: func() time.Time { return f.now }})
	f.exec(t, `INSERT INTO users (id, email) VALUES ($1, 'admin@example.com')`, f.user)

	authorize, err := f.svc.AuthorizeGitLab(ctx, f.user, seed.OrgID, "acme", gl.URL, gl.ClientID, gl.ClientSecret, "https://console.example.com/gitlab/authorized")
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(authorize)
	if _, err := f.svc.ConnectGitLab(ctx, f.user, seed.OrgID, gl.AuthorizationCode(), u.Query().Get("state")); err != nil {
		t.Fatal(err)
	}
	app, err := f.svc.AppByID(ctx, seed.AppID)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.svc.SelectRepository(ctx, f.user, app, glProject); err != nil {
		t.Fatal(err)
	}
	f.job = suspects.New(pool, suspects.NewHosts(f.svc), testutil.Logger(t), suspects.Options{Now: func() time.Time { return f.now }})
	f.exec(t, `UPDATE apps SET path_from = '/app/', path_to = '' WHERE id = $1`, seed.AppID)
	f.issue = f.newIssue(t, pyCharge, "v2")
	return f, gl
}

func glCommit(sha, message string, files ...string) gitlabfake.Commit {
	return gitlabfake.Commit{SHA: sha, Message: message, Author: "Ada Lovelace", Date: time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC), Files: files}
}

func glRequests(gl *gitlabfake.Server, contains string) int {
	n := 0
	for _, r := range gl.Requests() {
		if strings.Contains(r.Path, contains) {
			n++
		}
	}
	return n
}

// seedRange is a range where aaaa0003 last changed the failing line 42 and
// four more commits changed charge.py.
func seedRange(t *testing.T, f *fixture, gl *gitlabfake.Server) int64 {
	t.Helper()
	f.deploy(t, "v1", "base0001", 48*time.Hour)
	d2 := f.deploy(t, "v2", "head0001", 2*time.Hour)
	gl.AddCommits(glProject,
		glCommit("base0001", "Initial", chargePath),
		glCommit("aaaa0001", "Tidy the readme", "README.md"),
		glCommit("aaaa0002", "Log charges", chargePath),
		glCommit("aaaa0003", "Reject empty tokens\n\nLong body", chargePath),
		glCommit("aaaa0004", "Retry the gateway", chargePath, "billing/retry.py"),
		glCommit("head0001", "Rename a variable", chargePath),
	)
	gl.AddFile(glProject, "head0001", chargePath)
	gl.SetBlame(glProject, "head0001", chargePath,
		gitlabfake.BlameRange{Start: 1, End: 41, SHA: "base0001"},
		gitlabfake.BlameRange{Start: 42, End: 42, SHA: "aaaa0003"},
		gitlabfake.BlameRange{Start: 43, End: 90, SHA: "aaaa0002"})
	return d2
}

// TestGitLabSuspectCommitsRankLineBeforeFile: on GitLab the commit that last
// changed the failing line (REST blame) comes first, then the newest commits
// that changed the file, at most three.
func TestGitLabSuspectCommitsRankLineBeforeFile(t *testing.T) {
	f, gl := newGitLabFixture(t)
	d2 := seedRange(t, f, gl)

	f.run(t)
	got := f.forIssue(t)
	want := []string{"aaaa0003:line", "head0001:file", "aaaa0004:file"}
	if got.State != suspects.StateFound || !slices.Equal(shas(got), want) {
		t.Fatalf("suspects = %s %q %v, want found %v", got.State, got.Reason, shas(got), want)
	}
	first := got.Commits[0]
	if first.Message != "Reject empty tokens" || first.Author != "Ada Lovelace" || first.File != "/app/billing/charge.py" || first.Line != 42 || first.Time.IsZero() {
		t.Fatalf("first = %+v", first)
	}
	if got.Base != "base0001" || got.Head != "head0001" || got.Partial || got.Checked != 5 || got.Total != 5 || !got.Untrusted {
		t.Fatalf("range = %+v", got)
	}
	if lr := f.result(t, d2); !slices.Equal(shas(lr), want) {
		t.Fatalf("(issue, deploy) row = %v", shas(lr))
	}
	encoded := "/api/v4/projects/" + url.PathEscape(glProject) + "/repository/"
	if glRequests(gl, encoded+"compare") != 1 || glRequests(gl, encoded+"files/"+url.PathEscape(chargePath)+"/blame") != 1 {
		t.Fatalf("requests = %+v, want one compare and one blame of the URL-encoded project", gl.Requests())
	}
}

// TestGitLabSuspectCommitsPartialDiffs: when GitLab cuts the comparison's
// diffs (a too large diff, or a comparison that timed out), what it returned
// is still checked and the answer says the search was partial.
func TestGitLabSuspectCommitsPartialDiffs(t *testing.T) {
	for name, cut := range map[string]func(gl *gitlabfake.Server){
		"truncated diff": func(gl *gitlabfake.Server) { gl.TruncateDiff(glProject, chargePath) },
		"timed out":      func(gl *gitlabfake.Server) { gl.TimeOutCompare(glProject) },
	} {
		t.Run(name, func(t *testing.T) {
			f, gl := newGitLabFixture(t)
			d2 := seedRange(t, f, gl)
			cut(gl)

			f.run(t)
			got := f.result(t, d2)
			want := []string{"aaaa0003:line", "head0001:file", "aaaa0004:file"}
			if got.State != suspects.StateFound || !slices.Equal(shas(got), want) {
				t.Fatalf("suspects = %s %q %v, want found %v", got.State, got.Reason, shas(got), want)
			}
			if !got.Partial || got.Checked != 5 || got.Total != 5 || !strings.Contains(got.Reason, "diffs") {
				t.Fatalf("result = %+v, want a partial search that names the cut diffs", got)
			}
		})
	}
}

// TestGitLabSuspectCommitsBrokenConnection: a refresh GitLab refuses is a
// setup gap on the answer, and the connection shows as broken.
func TestGitLabSuspectCommitsBrokenConnection(t *testing.T) {
	f, gl := newGitLabFixture(t)
	d2 := seedRange(t, f, gl)
	f.now = f.now.Add(3 * time.Hour)
	gl.RefuseRefresh(http.StatusBadRequest)

	f.run(t)
	if got := f.result(t, d2); got.State != suspects.StateNotKnown || got.Reason != suspects.ReasonBroken || got.Setup == nil {
		t.Fatalf("result = %+v, want the broken connection setup gap", got)
	}
	if c, err := f.svc.Connection(f.ctx, f.seed.OrgID); err != nil || c.Status != repoconn.StatusBroken {
		t.Fatalf("connection = %+v, %v; want broken", c, err)
	}
}
