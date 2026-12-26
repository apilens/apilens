//go:build integration

package issues_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/releases"
)

// release registers a version of the fixture's app first seen at firstSeen,
// as the release registry would, with commits shas.
func (f *fixture) release(t *testing.T, version string, firstSeen time.Time, shas ...string) {
	t.Helper()
	p := releases.ParseColumns(version)
	var id uuid.UUID
	if err := f.pool.QueryRow(f.ctx, `
		INSERT INTO releases (project_id, app_id, version, semver_major, semver_minor, semver_patch, semver_prerelease, semver_build, first_seen, last_seen, source)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, 'sdk') RETURNING id`,
		f.seed.ProjectID, f.seed.AppID, version, p.Major, p.Minor, p.Patch, p.Prerelease, p.Build, firstSeen).Scan(&id); err != nil {
		t.Fatal(err)
	}
	for i, sha := range shas {
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO release_commits (release_id, sha, position) VALUES ($1, $2, $3)`, id, sha, i); err != nil {
			t.Fatal(err)
		}
	}
}

// occur inserts one occurrence of the seeded Issue's exception in release at.
func (f *fixture) occur(t *testing.T, release string, at time.Time) {
	t.Helper()
	row := f.exception("production", "KeyError: order 9", pyTrace, at, "bob")
	row.Release = release
	f.insert(t, row)
}

type issueReleases struct {
	Status, Resolution                         string
	First, Last, ResolvedIn, Commit, Regressed *string
	RegressedFlag                              bool
}

func (f *fixture) releasesOf(t *testing.T, id uuid.UUID) issueReleases {
	t.Helper()
	var r issueReleases
	if err := f.pool.QueryRow(f.ctx, `
		SELECT status, resolution, first_release, last_release, resolved_in_release, resolved_in_commit, regressed_in_release, regressed
		FROM issues WHERE id = $1`, id).Scan(&r.Status, &r.Resolution, &r.First, &r.Last, &r.ResolvedIn, &r.Commit, &r.Regressed, &r.RegressedFlag); err != nil {
		t.Fatal(err)
	}
	return r
}

func (f *fixture) resolve(t *testing.T, id uuid.UUID, resolution, release, commit string) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `
		UPDATE issues SET status = 'resolved', resolved_at = $2, resolution = $3,
			resolved_in_release = NULLIF($4, ''), resolved_in_commit = NULLIF($5, ''), regressed = false WHERE id = $1`,
		id, f.now, resolution, release, commit); err != nil {
		t.Fatal(err)
	}
}

func str(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

// seedReleaseIssue creates the Issue with occurrences in v1.0.0 then
// v1.1.0, and returns it.
func (f *fixture) seedReleaseIssue(t *testing.T) uuid.UUID {
	t.Helper()
	f.release(t, "v1.0.0", f.now.Add(-time.Hour))
	f.release(t, "v1.1.0", f.now.Add(-30*time.Minute))
	f.occur(t, "v1.0.0", f.now.Add(-10*time.Minute))
	f.occur(t, "v1.1.0", f.now.Add(-8*time.Minute))
	f.occur(t, "", f.now.Add(-7*time.Minute))
	f.run(t)
	got := f.issues(t)
	if len(got) != 1 {
		t.Fatalf("issues = %+v", got)
	}
	return got[0].ID
}

func (f *fixture) later(t *testing.T) {
	t.Helper()
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
}

func TestUpkeepSetsTheFirstAndLastRelease(t *testing.T) {
	f := newFixture(t)
	id := f.seedReleaseIssue(t)
	if got := f.releasesOf(t, id); str(got.First) != "v1.0.0" || str(got.Last) != "v1.1.0" || got.Resolution != "none" {
		t.Fatalf("after first run: first %s, last %s, %+v", str(got.First), str(got.Last), got)
	}
	// An occurrence in the older release later moves neither.
	f.occur(t, "v1.0.0", f.now.Add(time.Minute))
	f.later(t)
	if got := f.releasesOf(t, id); str(got.First) != "v1.0.0" || str(got.Last) != "v1.1.0" {
		t.Fatalf("after an older release: first %s, last %s", str(got.First), str(got.Last))
	}
	// A newer release moves the last one only.
	f.release(t, "v1.2.0", f.now)
	f.occur(t, "v1.2.0", f.now.Add(time.Minute))
	f.later(t)
	if got := f.releasesOf(t, id); str(got.First) != "v1.0.0" || str(got.Last) != "v1.2.0" {
		t.Fatalf("after a newer release: first %s, last %s", str(got.First), str(got.Last))
	}
}

func TestAnIssueFirstSeenWithoutAReleaseHasNoFirstRelease(t *testing.T) {
	f := newFixture(t)
	f.occur(t, "", f.now.Add(-10*time.Minute))
	f.run(t)
	id := f.issues(t)[0].ID
	f.release(t, "v1.0.0", f.now)
	f.occur(t, "v1.0.0", f.now.Add(time.Minute))
	f.later(t)
	if got := f.releasesOf(t, id); got.First != nil || str(got.Last) != "v1.0.0" {
		t.Fatalf("first %s, last %s; want no first release, last v1.0.0", str(got.First), str(got.Last))
	}
}

func TestResolvedInTheNextReleaseRegressesOnlyInALaterRelease(t *testing.T) {
	f := newFixture(t)
	id := f.seedReleaseIssue(t)
	f.resolve(t, id, "next_release", "v1.1.0", "")

	// The release it was resolved in, an older one and none keep it resolved.
	f.occur(t, "v1.1.0", f.now.Add(time.Minute))
	f.occur(t, "v1.0.0", f.now.Add(time.Minute))
	f.occur(t, "", f.now.Add(2*time.Minute))
	f.later(t)
	if got := f.releasesOf(t, id); got.Status != "resolved" || got.RegressedFlag {
		t.Fatalf("occurrences in old releases: %+v", got)
	}

	f.release(t, "v1.2.0", f.now)
	f.occur(t, "v1.2.0", f.now.Add(time.Minute))
	f.later(t)
	got := f.releasesOf(t, id)
	if got.Status != "unresolved" || !got.RegressedFlag || str(got.Regressed) != "v1.2.0" || got.Resolution != "none" || got.ResolvedIn != nil {
		t.Fatalf("after v1.2.0: %+v, regressed in %s", got, str(got.Regressed))
	}
}

func TestResolvedInAReleaseFollowsTheProjectOrdering(t *testing.T) {
	for _, c := range []struct {
		ordering  string
		regresses bool
	}{{"time", true}, {"semver", false}} {
		t.Run(c.ordering, func(t *testing.T) {
			f := newFixture(t)
			if _, err := f.pool.Exec(f.ctx, `UPDATE projects SET release_ordering = $2 WHERE id = $1`, f.seed.ProjectID, c.ordering); err != nil {
				t.Fatal(err)
			}
			f.release(t, "v2.0.0", f.now.Add(-time.Hour))
			f.occur(t, "v2.0.0", f.now.Add(-10*time.Minute))
			f.run(t)
			id := f.issues(t)[0].ID
			f.resolve(t, id, "in_release", "v2.0.0", "")
			// A hotfix of the old line, first seen after v2.0.0: later by
			// time, earlier by semver.
			f.release(t, "v1.9.1", f.now)
			f.occur(t, "v1.9.1", f.now.Add(time.Minute))
			f.later(t)
			got := f.releasesOf(t, id)
			if c.regresses != (got.Status == "unresolved") {
				t.Fatalf("%s: %+v, want regressed %v", c.ordering, got, c.regresses)
			}
			if c.regresses && str(got.Regressed) != "v1.9.1" {
				t.Fatalf("regressed in %s, want v1.9.1", str(got.Regressed))
			}
		})
	}
}

func TestResolvedInACommitWaitsForTheReleaseThatShipsIt(t *testing.T) {
	f := newFixture(t)
	id := f.seedReleaseIssue(t)
	f.resolve(t, id, "in_commit", "", "a41c9e2")

	// Before any release holds the commit, nothing brings it back.
	f.occur(t, "v1.1.0", f.now.Add(time.Minute))
	f.later(t)
	if got := f.releasesOf(t, id); got.Status != "resolved" || got.ResolvedIn != nil {
		t.Fatalf("before the release: %+v", got)
	}

	f.release(t, "v1.2.0", f.now, "ffff0000", "a41c9e2d0c")
	f.occur(t, "v1.2.0", f.now.Add(time.Minute)) // the release with the fix itself
	f.later(t)
	if got := f.releasesOf(t, id); got.Status != "resolved" || str(got.ResolvedIn) != "v1.2.0" || str(got.Commit) != "a41c9e2" {
		t.Fatalf("after the release with the commit: %+v, resolved in %s", got, str(got.ResolvedIn))
	}

	f.release(t, "v1.3.0", f.now)
	f.occur(t, "v1.3.0", f.now.Add(time.Minute))
	f.later(t)
	if got := f.releasesOf(t, id); got.Status != "unresolved" || str(got.Regressed) != "v1.3.0" || got.Commit != nil {
		t.Fatalf("after v1.3.0: %+v", got)
	}
}

func TestResolvedNowRegressesWithTheRelease(t *testing.T) {
	f := newFixture(t)
	id := f.seedReleaseIssue(t)
	f.resolve(t, id, "now", "", "")
	f.occur(t, "v1.0.0", f.now.Add(time.Minute))
	f.later(t)
	if got := f.releasesOf(t, id); got.Status != "unresolved" || str(got.Regressed) != "v1.0.0" {
		t.Fatalf("resolved now, seen in an old release: %+v", got)
	}
}

func TestAutoResolveResolvesNow(t *testing.T) {
	f := newFixture(t)
	id := f.seedReleaseIssue(t)
	f.now = f.now.Add(15 * 24 * time.Hour)
	f.run(t)
	if got := f.releasesOf(t, id); got.Status != "resolved" || got.Resolution != "now" {
		t.Fatalf("auto-resolved: %+v", got)
	}
}
