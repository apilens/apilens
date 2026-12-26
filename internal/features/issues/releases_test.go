package issues

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/releases"
)

// testOrder is three releases of one app whose time and semver orders
// differ: v1.9.0, then v2.0.0, then the hotfix v1.9.1.
//
//	time:   v1.9.0 < v2.0.0 < v1.9.1
//	semver: v1.9.0 < v1.9.1 < v2.0.0
func testOrder(ordering string) Order {
	t0 := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	return NewOrder([]releases.Entry{
		releases.NewEntry(uuid.New(), "v2.0.0", t0.Add(time.Hour)),
		releases.NewEntry(uuid.New(), "v1.9.1", t0.Add(2*time.Hour)),
		releases.NewEntry(uuid.New(), "v1.9.0", t0),
	}, ordering)
}

func TestRegresses(t *testing.T) {
	at := time.Date(2026, 12, 14, 10, 0, 30, 0, time.UTC) // resolved half a minute into 10:00
	sameMinute, later := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC), at.Add(time.Minute)
	type tc struct {
		name       string
		resolution string
		resolvedIn string
		release    string
		last       time.Time
		time       bool // regresses under time ordering
		semver     bool // regresses under semver ordering
	}
	cases := []tc{
		{"now: any later occurrence", ResolutionNow, "", "v1.9.0", later, true, true},
		{"now: an occurrence with no release", ResolutionNow, "", "", later, true, true},
		{"now: not in the minute it was resolved", ResolutionNow, "", "v2.0.0", sameMinute, false, false},
		{"none (resolved before resolutions) acts as now", ResolutionNone, "", "", later, true, true},

		{"next release: the same release does not", ResolutionNextRelease, "v2.0.0", "v2.0.0", later, false, false},
		{"next release: an older release does not", ResolutionNextRelease, "v2.0.0", "v1.9.0", later, false, false},
		{"next release: the hotfix is after v2.0.0 by time only", ResolutionNextRelease, "v2.0.0", "v1.9.1", later, true, false},
		{"next release: v2.0.0 is after the hotfix by semver only", ResolutionNextRelease, "v1.9.1", "v2.0.0", later, false, true},
		{"next release: no release when resolved, any release does", ResolutionNextRelease, "", "v1.9.0", later, true, true},
		{"next release: an occurrence with no release does not", ResolutionNextRelease, "", "", later, false, false},
		{"next release: a release not yet registered is the newest", ResolutionNextRelease, "v2.0.0", "v3.0.0", later, true, true},
		{"next release: not in the minute it was resolved", ResolutionNextRelease, "v1.9.0", "v2.0.0", sameMinute, false, false},

		{"in release: the release itself does not", ResolutionInRelease, "v1.9.1", "v1.9.1", later, false, false},
		{"in release: a later release does", ResolutionInRelease, "v1.9.0", "v2.0.0", later, true, true},
		{"in release v2.0.0: the hotfix by time", ResolutionInRelease, "v2.0.0", "v1.9.1", later, true, false},
		{"in release v1.9.1: v2.0.0 by semver", ResolutionInRelease, "v1.9.1", "v2.0.0", later, false, true},
		{"in release: no release on the occurrence", ResolutionInRelease, "v1.9.0", "", later, false, false},

		{"in commit: waits for a release with the commit", ResolutionInCommit, "", "v2.0.0", later, false, false},
		{"in commit: the release with it does not", ResolutionInCommit, "v2.0.0", "v2.0.0", later, false, false},
		{"in commit: after the release with it", ResolutionInCommit, "v1.9.0", "v1.9.1", later, true, true},
		{"in commit shipped in v2.0.0: the hotfix by time", ResolutionInCommit, "v2.0.0", "v1.9.1", later, true, false},
		{"in commit: no release on the occurrence", ResolutionInCommit, "v1.9.0", "", later, false, false},
	}
	for _, c := range cases {
		for _, ordering := range []string{releases.OrderingTime, releases.OrderingSemver} {
			want := c.time
			if ordering == releases.OrderingSemver {
				want = c.semver
			}
			r := Resolved{Resolution: c.resolution, At: at, Release: c.resolvedIn}
			if got := Regresses(r, c.release, c.last, testOrder(ordering)); got != want {
				t.Errorf("%s (%s): Regresses = %v, want %v", c.name, ordering, got, want)
			}
		}
	}
}

func TestOrderLatestAndCompare(t *testing.T) {
	for ordering, want := range map[string]string{releases.OrderingTime: "v1.9.1", releases.OrderingSemver: "v2.0.0"} {
		o := testOrder(ordering)
		if got := o.Latest("v1.9.0", "v2.0.0", "v1.9.1", ""); got != want {
			t.Errorf("%s: Latest = %q, want %q", ordering, got, want)
		}
		if o.Compare("v9.9.9", "v2.0.0") <= 0 || o.Compare("v1.9.0", "v9.9.9") >= 0 {
			t.Errorf("%s: an unregistered version must be the newest", ordering)
		}
		if o.Newest() != want || o.Ordering() != ordering {
			t.Errorf("%s: Newest = %q", ordering, o.Newest())
		}
		if got := o.Before(want); got == "" || got == want {
			t.Errorf("%s: Before(%s) = %q", ordering, want, got)
		}
		if o.Before("v1.9.0") != "" || o.Before("v9.9.9") != "" {
			t.Errorf("%s: Before the first or an unknown release must be empty", ordering)
		}
		if !o.Known("v1.9.0") || o.Known("v9.9.9") {
			t.Errorf("%s: Known", ordering)
		}
	}
	if got := (Order{}).Latest(); got != "" {
		t.Errorf("empty Latest = %q", got)
	}
}

func TestNormalizeCommit(t *testing.T) {
	for in, want := range map[string]bool{"A41C9E2": true, " a41c9e2 ": true, "abc": false, "a41c9z2": false, "": false} {
		if _, ok := NormalizeCommit(in); ok != want {
			t.Errorf("NormalizeCommit(%q) ok = %v, want %v", in, ok, want)
		}
	}
	if got, _ := NormalizeCommit(" A41C9E2 "); got != "a41c9e2" {
		t.Errorf("NormalizeCommit lowercases and trims: %q", got)
	}
}
