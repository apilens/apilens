//go:build integration

package issues_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/testutil"
)

type commitSpec struct {
	sha   string
	files []string
}

// releaseWith registers a version with head commit head and commits (newest
// first), each changing files.
func (f *fixture) releaseWith(t *testing.T, version, head string, firstSeen time.Time, commits ...commitSpec) uuid.UUID {
	t.Helper()
	p := releases.ParseColumns(version)
	var id uuid.UUID
	if err := f.pool.QueryRow(f.ctx, `
		INSERT INTO releases (project_id, app_id, version, semver_major, semver_minor, semver_patch, semver_prerelease, semver_build, commit, first_seen, last_seen, source)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, 'api') RETURNING id`,
		f.seed.ProjectID, f.seed.AppID, version, p.Major, p.Minor, p.Patch, p.Prerelease, p.Build, head, firstSeen).Scan(&id); err != nil {
		t.Fatal(err)
	}
	for i, c := range commits {
		files := []map[string]string{}
		for _, path := range c.files {
			files = append(files, map[string]string{"path": path, "change": "M"})
		}
		raw, _ := json.Marshal(files)
		if _, err := f.pool.Exec(f.ctx, `
			INSERT INTO release_commits (release_id, sha, position, repository, message, author_name, author_email, files)
			VALUES ($1, $2, $3, 'acme/shop', 'change '||$2, 'dana', 'dana@example.com', $4)`, id, c.sha, i, raw); err != nil {
			t.Fatal(err)
		}
	}
	return id
}

type storedSuspect struct {
	SHA, Source, Release, Basis, Path, CommitPath *string
	Line, Files                                   int
}

func (f *fixture) suspect(t *testing.T, issue uuid.UUID) (storedSuspect, bool) {
	t.Helper()
	var s storedSuspect
	err := f.pool.QueryRow(f.ctx, `
		SELECT sha, source, release_version, basis_release, path, commit_path, line, files_changed FROM issue_suspects WHERE issue_id = $1`, issue).
		Scan(&s.SHA, &s.Source, &s.Release, &s.Basis, &s.Path, &s.CommitPath, &s.Line, &s.Files)
	if err != nil {
		return s, false
	}
	return s, true
}

// The trace of the fixture (pyTrace) fails in /app/orders.py line 42.
func TestSuspectIsTheNewestCommitOfTheFirstReleaseThatChangedTheFrame(t *testing.T) {
	f := newFixture(t)
	f.releaseWith(t, "v1.0.0", "aaaa1", f.now.Add(-2*time.Hour), commitSpec{"aaaa1", []string{"services/api/orders.py"}})
	f.releaseWith(t, "v1.1.0", "cccc3", f.now.Add(-time.Hour),
		commitSpec{"cccc3", []string{"README.md"}},
		commitSpec{"bbbb2", []string{"orders.py", "tests/test_orders.py"}},
	)
	f.occur(t, "v1.1.0", f.now.Add(-10*time.Minute))
	f.run(t)
	id := f.issues(t)[0].ID
	s, ok := f.suspect(t, id)
	if !ok || str(s.SHA) != "bbbb2" || str(s.Source) != issues.SuspectSourceReleaseCommits || str(s.Release) != "v1.1.0" ||
		str(s.Path) != "/app/orders.py" || s.Line != 42 || str(s.CommitPath) != "orders.py" || s.Files != 2 {
		t.Fatalf("suspect = %+v (sha %s, release %s), want bbbb2 of v1.1.0 for /app/orders.py:42", s, str(s.SHA), str(s.Release))
	}

	// "Not the cause": the next run searches again without it and finds
	// the commit of the release before that changed the file.
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO issue_suspect_dismissals (issue_id, sha) VALUES ($1, 'bbbb2')`, id); err != nil {
		t.Fatal(err)
	}
	if err := issues.RecomputeSuspect(f.ctx, f.pool, id); err != nil {
		t.Fatal(err)
	}
	f.later(t)
	if s, _ := f.suspect(t, id); str(s.SHA) != "aaaa1" || str(s.Release) != "v1.0.0" || str(s.Basis) != "v1.1.0" || str(s.CommitPath) != "services/api/orders.py" {
		t.Fatalf("after dismissing bbbb2: %s of %s (basis %s), want aaaa1 of v1.0.0", str(s.SHA), str(s.Release), str(s.Basis))
	}
	// Nothing changes on a later run.
	f.later(t)
	if s, _ := f.suspect(t, id); str(s.SHA) != "aaaa1" {
		t.Fatalf("a later run moved the suspect to %s", str(s.SHA))
	}
}

func TestSuspectIsLookedForAgainWhenCommitsArriveLater(t *testing.T) {
	f := newFixture(t)
	rel := f.releaseWith(t, "v2.0.0", "", f.now.Add(-time.Hour))
	f.occur(t, "v2.0.0", f.now.Add(-10*time.Minute))
	f.run(t)
	id := f.issues(t)[0].ID
	if s, ok := f.suspect(t, id); !ok || s.SHA != nil || str(s.Path) != "/app/orders.py" {
		t.Fatalf("without commits: %+v, %v; want a row with no sha", s, ok)
	}
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO release_commits (release_id, sha, position, files) VALUES ($1, 'eeee5', 0, '[{"path":"orders.py","change":"M"}]')`, rel); err != nil {
		t.Fatal(err)
	}
	// Not before the retry wait.
	f.later(t)
	if s, _ := f.suspect(t, id); s.SHA != nil {
		t.Fatalf("looked again after 5 minutes: %s", str(s.SHA))
	}
	if _, err := f.pool.Exec(f.ctx, `UPDATE issue_suspects SET computed_at = computed_at - interval '20 minutes' WHERE issue_id = $1`, id); err != nil {
		t.Fatal(err)
	}
	f.later(t)
	if s, _ := f.suspect(t, id); str(s.SHA) != "eeee5" {
		t.Fatalf("after the retry wait: %s, want eeee5", str(s.SHA))
	}
}

type fakeBlamer struct {
	calls []string
	sha   string
}

func (b *fakeBlamer) Blame(_ context.Context, _ uuid.UUID, ref, path string, line int) (issues.BlamedCommit, error) {
	b.calls = append(b.calls, ref+":"+path)
	if path != "orders.py" || line != 42 {
		return issues.BlamedCommit{}, issues.ErrNoBlame
	}
	return issues.BlamedCommit{SHA: b.sha, Repository: "acme/shop", Message: "touched line 42", AuthorName: "lee"}, nil
}

func TestBlameIsPreferredWhenConnected(t *testing.T) {
	f := newFixture(t)
	blamer := &fakeBlamer{sha: "ffff6"}
	f.upkeep = issues.New(f.pool, f.conn, testutil.Logger(t), issues.Options{Now: func() time.Time { return f.now }, Settle: time.Minute, Blamer: blamer})
	f.releaseWith(t, "v3.0.0", "head9", f.now.Add(-time.Hour), commitSpec{"bbbb2", []string{"orders.py"}})
	f.occur(t, "v3.0.0", f.now.Add(-10*time.Minute))
	f.run(t)
	id := f.issues(t)[0].ID
	s, _ := f.suspect(t, id)
	if str(s.SHA) != "ffff6" || str(s.Source) != issues.SuspectSourceBlame || str(s.Release) != "v3.0.0" || str(s.CommitPath) != "orders.py" {
		t.Fatalf("suspect = %s (%s), want ffff6 by blame", str(s.SHA), str(s.Source))
	}
	if len(blamer.calls) == 0 || blamer.calls[0] != "head9:orders.py" {
		t.Fatalf("blame calls = %v, want the release head and the file the release's commit changed", blamer.calls)
	}
	// A dismissed blamed commit falls back to the commit by file.
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO issue_suspect_dismissals (issue_id, sha) VALUES ($1, 'ffff6')`, id); err != nil {
		t.Fatal(err)
	}
	if err := issues.RecomputeSuspect(f.ctx, f.pool, id); err != nil {
		t.Fatal(err)
	}
	f.later(t)
	if s, _ := f.suspect(t, id); str(s.SHA) != "bbbb2" || str(s.Source) != issues.SuspectSourceReleaseCommits {
		t.Fatalf("after dismissing the blamed commit: %s (%s), want bbbb2 by file", str(s.SHA), str(s.Source))
	}
}
