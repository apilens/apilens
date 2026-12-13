//go:build integration

package suspects_test

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/identity/keys"
	"github.com/apilens/apilens/internal/repoconn"
	"github.com/apilens/apilens/internal/repoconn/githubfake"
	"github.com/apilens/apilens/internal/stacktrace"
	"github.com/apilens/apilens/internal/suspects"
	"github.com/apilens/apilens/internal/testutil"
)

const (
	repo = "acme/shop"
	// pyCharge fails at line 42 of /app/billing/charge.py, which the app's
	// path mapping turns into billing/charge.py.
	pyCharge = "Traceback (most recent call last):\n" +
		"  File \"/usr/lib/python3.12/site-packages/stripe/api.py\", line 9, in post\n    resp = send()\n" +
		"  File \"/app/billing/charge.py\", line 42, in charge\n    gateway.post()\n" +
		"ValueError: card declined"
	chargePath = "billing/charge.py"
)

type fixture struct {
	ctx   context.Context
	pool  *pgxpool.Pool
	seed  bootstrap.Result
	gh    *githubfake.Server
	svc   *repoconn.Service
	job   *suspects.Job
	now   time.Time
	user  uuid.UUID
	issue uuid.UUID
}

// newFixture is an organization connected to a fake GitHub holding acme/shop,
// an app that picked it with the path mapping /app/ -> "", and one Issue
// failing at charge.py:42. The history has no commits yet.
func newFixture(t *testing.T) *fixture {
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
	f := &fixture{ctx: ctx, pool: pool, seed: seed, gh: githubfake.New(t), now: time.Now().UTC().Truncate(time.Second), user: uuid.New()}
	f.gh.Now = func() time.Time { return f.now }
	f.svc = repoconn.New(pool, sealer, audit.New(pool), testutil.Logger(t), repoconn.Options{Now: func() time.Time { return f.now }})
	f.exec(t, `INSERT INTO users (id, email) VALUES ($1, 'admin@example.com')`, f.user)
	f.connect(t)
	f.job = suspects.New(pool, suspects.NewHosts(f.svc), testutil.Logger(t), suspects.Options{Now: func() time.Time { return f.now }})
	f.exec(t, `UPDATE apps SET path_from = '/app/', path_to = '' WHERE id = $1`, seed.AppID)
	f.issue = f.newIssue(t, pyCharge, "v2")
	return f
}

func (f *fixture) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, sql, args...); err != nil {
		t.Fatal(err)
	}
}

// connect runs the manifest and installation flows against the fake and picks
// acme/shop for the app.
func (f *fixture) connect(t *testing.T) {
	t.Helper()
	start, err := f.svc.StartManifest(f.ctx, f.user, f.gh.URL, "https://console.example.com")
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(start.PostURL)
	if _, err := f.svc.CompleteManifest(f.ctx, f.user, f.gh.ManifestCode(), u.Query().Get("state")); err != nil {
		t.Fatal(err)
	}
	f.gh.Install(7, "acme", githubfake.Repo{FullName: repo})
	install, err := f.svc.InstallURL(f.ctx, f.user, f.seed.OrgID, "acme")
	if err != nil {
		t.Fatal(err)
	}
	iu, _ := url.Parse(install)
	if _, err := f.svc.Connect(f.ctx, f.user, f.seed.OrgID, 7, f.gh.UserCode(7), iu.Query().Get("state")); err != nil {
		t.Fatal(err)
	}
	app, err := f.svc.AppByID(f.ctx, f.seed.AppID)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.svc.SelectRepository(f.ctx, f.user, app, repo); err != nil {
		t.Fatal(err)
	}
}

// newIssue inserts an Issue with the parsed stack that first appeared in release.
func (f *fixture) newIssue(t *testing.T, payload, release string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	var frames any
	if parsed := stacktrace.Parse(payload); parsed != nil {
		frames = parsed.JSON()
	}
	f.exec(t, `INSERT INTO issues (id, project_id, app_id, fingerprint, fingerprint_version, source, title, stack_frames, first_seen, last_seen, first_seen_release)
		VALUES ($1, $2, $3, $4, 1, 'exception', 'ValueError', $5::jsonb, $6, $6, $7)`,
		id, f.seed.ProjectID, f.seed.AppID, strings.ReplaceAll(id.String(), "-", "")[:16], frames, f.now.Add(-time.Hour), release)
	return id
}

// deploy inserts a Deploy replacing the app's latest one and returns its id.
func (f *fixture) deploy(t *testing.T, release, commit string, ago time.Duration) int64 {
	t.Helper()
	var id int64
	if err := f.pool.QueryRow(f.ctx, `INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source, previous_id)
		VALUES ($1, $2, 'production', $3, $4, $5, $5, 'inferred',
			(SELECT id FROM deploys WHERE app_id = $2 AND environment = 'production' ORDER BY first_seen DESC, id DESC LIMIT 1)) RETURNING id`,
		f.seed.ProjectID, f.seed.AppID, release, commit, f.now.Add(-ago)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func commit(sha, message string, files ...string) githubfake.Commit {
	return githubfake.Commit{SHA: sha, Message: message, Author: "Ada Lovelace", Date: time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC), Files: files}
}

// history seeds the fake with commits, oldest first, and the head's charge.py.
func (f *fixture) history(commits ...githubfake.Commit) {
	f.gh.AddCommits(repo, commits...)
}

func (f *fixture) run(t *testing.T) {
	t.Helper()
	if err := f.job.Run(f.ctx); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) result(t *testing.T, deploy int64) suspects.Result {
	t.Helper()
	r, err := suspects.Load(f.ctx, f.pool, f.issue, deploy)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (f *fixture) forIssue(t *testing.T) suspects.Result {
	t.Helper()
	r, err := suspects.ForIssue(f.ctx, f.pool, f.issue, stacktrace.Parse(pyCharge))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func shas(r suspects.Result) []string {
	out := make([]string, len(r.Commits))
	for i, c := range r.Commits {
		out[i] = c.SHA + ":" + c.Match
	}
	return out
}

func (f *fixture) requests(contains string) int {
	n := 0
	for _, r := range f.gh.Requests() {
		if strings.Contains(r.Path, contains) {
			n++
		}
	}
	return n
}

// TestSuspectCommitsRankLineBeforeFile: the commit that last changed the
// failing line comes first, then commits that changed the file, and a commit
// of another file is left out. The Issue reads the answer of the Deploy it
// first appeared in.
func TestSuspectCommitsRankLineBeforeFile(t *testing.T) {
	f := newFixture(t)
	f.deploy(t, "v1", "base0001", 48*time.Hour)
	d2 := f.deploy(t, "v2", "head0001", 2*time.Hour)
	f.history(
		commit("base0001", "Initial", chargePath),
		commit("aaaa0001", "Tidy the readme", "README.md"),
		commit("aaaa0002", "Log charges", chargePath),
		commit("aaaa0003", "Reject empty tokens\n\nLong body", chargePath),
		commit("head0001", "Rename a variable", chargePath),
	)
	f.gh.AddFile(repo, "head0001", chargePath)
	f.gh.SetBlame(repo, "head0001", chargePath,
		githubfake.BlameRange{Start: 1, End: 41, SHA: "base0001"},
		githubfake.BlameRange{Start: 42, End: 42, SHA: "aaaa0003"},
		githubfake.BlameRange{Start: 43, End: 90, SHA: "aaaa0002"})

	if got := f.forIssue(t); got.State != suspects.StatePending {
		t.Fatalf("before the job: %+v, want pending", got)
	}
	f.run(t)

	got := f.forIssue(t)
	want := []string{"aaaa0003:line", "head0001:file", "aaaa0002:file"}
	if got.State != suspects.StateFound || !slices.Equal(shas(got), want) {
		t.Fatalf("suspects = %s %v, want found %v", got.State, shas(got), want)
	}
	first := got.Commits[0]
	if first.Message != "Reject empty tokens" || first.Author != "Ada Lovelace" || first.File != "/app/billing/charge.py" || first.Line != 42 || first.Function != "charge" || first.Time.IsZero() {
		t.Fatalf("first = %+v", first)
	}
	if got.Base != "base0001" || got.Head != "head0001" || got.Partial || got.Checked != 4 || got.Total != 4 || !got.Untrusted {
		t.Fatalf("range = %+v", got)
	}
	if lr := f.result(t, d2); !slices.Equal(shas(lr), want) {
		t.Fatalf("(issue, deploy) row = %v", shas(lr))
	}
	if f.requests("/compare/") != 1 {
		t.Fatalf("%d compare requests, want 1", f.requests("/compare/"))
	}
}

// TestSuspectCommitsPartialAndCached: past 250 commits the latest 250 are
// checked and the answer says so; a commit's files are fetched once.
func TestSuspectCommitsPartialAndCached(t *testing.T) {
	f := newFixture(t)
	f.deploy(t, "v1", "base0001", 48*time.Hour)
	d2 := f.deploy(t, "v2", "head0001", 2*time.Hour)
	commits := []githubfake.Commit{commit("base0001", "Initial", chargePath)}
	for i := 1; i <= 300; i++ {
		files := []string{chargePath}
		if i > 298 { // the two newest only touch another file
			files = []string{"README.md"}
		}
		commits = append(commits, commit(fmt.Sprintf("c%07d", i), fmt.Sprintf("Change %d", i), files...))
	}
	commits[300].SHA = "head0001"
	f.history(commits...)
	f.gh.AddFile(repo, "head0001", chargePath)

	f.run(t)
	got := f.result(t, d2)
	if got.State != suspects.StateFound || !got.Partial || got.Checked != 250 || got.Total != 300 || !strings.Contains(got.Reason, "250 of 300") {
		t.Fatalf("result = %+v, want a partial search of 250 of 300", got)
	}
	if want := []string{"c0000298:file", "c0000297:file", "c0000296:file"}; !slices.Equal(shas(got), want) {
		t.Fatalf("suspects = %v, want %v", shas(got), want)
	}
	fetched := f.requests("/commits/")
	if fetched != 5 {
		t.Fatalf("%d commit file requests, want 5 (two README commits and three matches)", fetched)
	}

	f.exec(t, `UPDATE suspect_commits SET next_attempt_at = $1`, f.now)
	f.run(t)
	if again := f.requests("/commits/"); again != fetched {
		t.Fatalf("%d commit file requests after a recompute, want the cached %d", again, fetched)
	}
	if f.requests("/compare/") != 2 {
		t.Fatalf("%d compare requests, want a second look", f.requests("/compare/"))
	}
}

// TestSuspectCommitsRanges: an Incident asks for its Suspect deploy and reads
// the range of that Deploy; the Issue keeps the range of the Deploy it first
// appeared in, and the Deploy it regressed in once it regressed.
func TestSuspectCommitsRanges(t *testing.T) {
	f := newFixture(t)
	f.deploy(t, "v1", "base0001", 72*time.Hour)
	d2 := f.deploy(t, "v2", "head0002", 48*time.Hour)
	d3 := f.deploy(t, "v3", "head0003", time.Hour)
	f.history(
		commit("base0001", "Initial", chargePath),
		commit("head0002", "Second", chargePath),
		commit("head0003", "Third", chargePath),
	)
	f.gh.AddFile(repo, "head0002", chargePath)
	f.gh.AddFile(repo, "head0003", chargePath)
	if err := suspects.Request(f.ctx, f.pool, f.issue, d3, f.now); err != nil {
		t.Fatal(err)
	}
	f.run(t)

	if got := f.result(t, d3); got.Base != "head0002" || got.Head != "head0003" || !slices.Equal(shas(got), []string{"head0003:file"}) {
		t.Fatalf("incident range = %+v %v", got, shas(got))
	}
	if got := f.forIssue(t); got.Base != "base0001" || got.Head != "head0002" || !slices.Equal(shas(got), []string{"head0002:file"}) {
		t.Fatalf("first-seen range = %+v %v", got, shas(got))
	}
	if f.result(t, d2).State != suspects.StateFound {
		t.Fatal("the first-seen Deploy was not worked")
	}

	f.exec(t, `UPDATE issues SET regressed_in_release = 'v3' WHERE id = $1`, f.issue)
	if got := f.forIssue(t); got.Head != "head0003" {
		t.Fatalf("regressed range = %+v, want the Deploy it regressed in", got)
	}
}

// TestSuspectCommitsPathMappingGap: with no frame file in the repository the
// answer is the setup gap, and no commit is compared.
func TestSuspectCommitsPathMappingGap(t *testing.T) {
	f := newFixture(t)
	f.deploy(t, "v1", "base0001", 48*time.Hour)
	f.deploy(t, "v2", "head0001", 2*time.Hour)
	f.history(commit("base0001", "Initial", "src/charge.py"), commit("head0001", "Change", "src/charge.py"))
	f.gh.AddFile(repo, "head0001", "src/charge.py") // the app maps /app/billing/ to billing/, which is not there

	f.run(t)
	got := f.forIssue(t)
	if got.State != suspects.StateNotKnown || got.Gap != suspects.GapPathMapping || got.Reason != "Frame paths don't match the repository; set the path mapping" || got.Setup == nil {
		t.Fatalf("result = %+v, want the path mapping setup gap", got)
	}
	if f.requests("/compare/") != 0 {
		t.Fatal("compared commits with a wrong path mapping")
	}
}

// TestSuspectCommitsNotKnown: each case gives its reason.
func TestSuspectCommitsNotKnown(t *testing.T) {
	library := "Traceback (most recent call last):\n  File \"/usr/lib/python3.12/site-packages/stripe/api.py\", line 9, in post\n    resp = send()\nValueError: x"
	for name, tc := range map[string]struct {
		prepare func(t *testing.T, f *fixture)
		want    string
	}{
		"no commit on the Deploy": {func(t *testing.T, f *fixture) { f.exec(t, `UPDATE deploys SET commit = '' WHERE release = 'v2'`) }, suspects.ReasonNoCommit},
		"no connection": {func(t *testing.T, f *fixture) {
			f.exec(t, `UPDATE apps SET connected_repository = NULL`)
			f.exec(t, `DELETE FROM repository_connections`)
		}, suspects.ReasonNoConnection},
		"bitbucket": {func(t *testing.T, f *fixture) {
			f.exec(t, `UPDATE apps SET connected_repository = NULL, repository_url = 'https://bitbucket.org/acme/shop'`)
		}, suspects.ReasonBitbucket},
		"no in-app frames": {func(t *testing.T, f *fixture) {
			f.issue = f.newIssue(t, library, "v2")
		}, suspects.ReasonNoFrames},
		"first deploy":                  {func(t *testing.T, f *fixture) { f.exec(t, `UPDATE deploys SET previous_id = NULL`) }, suspects.ReasonNoPrevious},
		"previous deploy has no commit": {func(t *testing.T, f *fixture) { f.exec(t, `UPDATE deploys SET commit = '' WHERE release = 'v1'`) }, suspects.ReasonNoCommit},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.deploy(t, "v1", "base0001", 48*time.Hour)
			f.deploy(t, "v2", "head0001", 2*time.Hour)
			f.history(commit("base0001", "Initial", chargePath), commit("head0001", "Change", chargePath))
			f.gh.AddFile(repo, "head0001", chargePath)
			tc.prepare(t, f)
			f.run(t)

			var got suspects.Result
			if name == "no in-app frames" {
				stack := stacktrace.Parse(library)
				var err error
				if got, err = suspects.ForIssue(f.ctx, f.pool, f.issue, stack); err != nil {
					t.Fatal(err)
				}
			} else {
				got = f.forIssue(t)
			}
			if got.State != suspects.StateNotKnown || got.Reason != tc.want {
				t.Fatalf("result = %s %q, want Not known %q", got.State, got.Reason, tc.want)
			}
		})
	}

	t.Run("no Release", func(t *testing.T) {
		f := newFixture(t)
		f.exec(t, `UPDATE issues SET first_seen_release = NULL`)
		if got := f.forIssue(t); got.State != suspects.StateNotKnown || got.Reason != suspects.ReasonNoRelease {
			t.Fatalf("result = %+v", got)
		}
	})
}

// TestSuspectCommitsKeepThePreviousAnswerOnFailure: a rate limit or an outage
// leaves the cached answer in place and the job tries again later.
func TestSuspectCommitsKeepThePreviousAnswerOnFailure(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		header http.Header
		retry  time.Duration
	}{
		"rate limited":       {http.StatusTooManyRequests, http.Header{"Retry-After": {"60"}}, 5 * time.Minute},
		"primary rate limit": {http.StatusForbidden, http.Header{"X-Ratelimit-Remaining": {"0"}}, 5 * time.Minute},
		"outage":             {http.StatusBadGateway, nil, 10 * time.Minute},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.deploy(t, "v1", "base0001", 48*time.Hour)
			d2 := f.deploy(t, "v2", "head0001", 2*time.Hour)
			f.history(commit("base0001", "Initial", chargePath), commit("head0001", "Change", chargePath))
			f.gh.AddFile(repo, "head0001", chargePath)
			f.run(t)
			before := f.result(t, d2)
			if before.State != suspects.StateFound || len(before.Commits) != 1 {
				t.Fatalf("first answer = %+v", before)
			}

			f.gh.Fail("/compare/", tc.status, tc.header, -1)
			f.exec(t, `UPDATE suspect_commits SET next_attempt_at = $1`, f.now)
			f.run(t)
			after := f.result(t, d2)
			if after.State != suspects.StateFound || !slices.Equal(shas(after), shas(before)) || !after.ComputedAt.Equal(before.ComputedAt) {
				t.Fatalf("answer after the failure = %+v, want the previous %+v", after, before)
			}
			var next time.Time
			var lastErr string
			if err := f.pool.QueryRow(f.ctx, `SELECT next_attempt_at, last_error FROM suspect_commits`).Scan(&next, &lastErr); err != nil {
				t.Fatal(err)
			}
			if !next.Equal(f.now.Add(tc.retry)) || lastErr == "" {
				t.Fatalf("next attempt = %v (%q), want %v", next, lastErr, f.now.Add(tc.retry))
			}

			// Not due yet: nothing is asked. Once due, with the host back, the answer is refreshed.
			compares := f.requests("/compare/")
			f.run(t)
			if f.requests("/compare/") != compares {
				t.Fatal("retried before the wait was over")
			}
			f.gh.ClearFailures()
			f.history(commit("zzzz0001", "Later", chargePath))
			f.now = f.now.Add(tc.retry + time.Second)
			f.run(t)
			if latest := f.result(t, d2); !latest.ComputedAt.After(before.ComputedAt) {
				t.Fatalf("answer not refreshed after the retry: %+v", latest)
			}
		})
	}
}

// TestSuspectCommitsBrokenConnection: a connection GitHub no longer honours
// is a setup gap on the answer, not a failure.
func TestSuspectCommitsBrokenConnection(t *testing.T) {
	f := newFixture(t)
	f.deploy(t, "v1", "base0001", 48*time.Hour)
	d2 := f.deploy(t, "v2", "head0001", 2*time.Hour)
	f.history(commit("base0001", "Initial", chargePath), commit("head0001", "Change", chargePath))
	f.gh.Revoke(7)
	f.run(t)
	if got := f.result(t, d2); got.State != suspects.StateNotKnown || got.Reason != suspects.ReasonBroken || got.Setup == nil {
		t.Fatalf("result = %+v, want the broken connection setup gap", got)
	}
}

// TestPathMappingCheck: with a Repository connection, the top in-app frame
// of the app's latest Issue is looked up at its commit through the path
// mapping, so a mapping that names no file in the repository is reported
// when it is saved, before any Incident.
func TestPathMappingCheck(t *testing.T) {
	f := newFixture(t)
	f.exec(t, `UPDATE issues SET stack_commit = 'head0001' WHERE id = $1`, f.issue)
	f.gh.AddFile(repo, "head0001", chargePath)

	check, err := f.job.CheckPathMapping(f.ctx, f.seed.AppID)
	if err != nil || check == nil || check.State != suspects.PathMatches || check.File != chargePath || check.Commit != "head0001" {
		t.Fatalf("check = %+v, %v, want the frame's file found", check, err)
	}

	f.exec(t, `UPDATE apps SET path_to = 'src/' WHERE id = $1`, f.seed.AppID)
	check, err = f.job.CheckPathMapping(f.ctx, f.seed.AppID)
	if err != nil || check == nil || check.State != suspects.PathMismatch || check.File != "src/"+chargePath || !strings.Contains(check.Reason, "frames don't match this mapping") {
		t.Fatalf("check = %+v, %v, want the mismatch reported", check, err)
	}

	f.exec(t, `UPDATE apps SET connected_repository = NULL WHERE id = $1`, f.seed.AppID)
	if check, err = f.job.CheckPathMapping(f.ctx, f.seed.AppID); err != nil || check != nil {
		t.Fatalf("check = %+v, %v, want none without a repository from the connection", check, err)
	}
}
