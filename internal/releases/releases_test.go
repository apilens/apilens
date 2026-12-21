package releases

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

func TestParseSemver(t *testing.T) {
	ok := map[string]Semver{
		"1.4.0":              {Major: 1, Minor: 4},
		"v2.0.10":            {Major: 2, Patch: 10},
		"V0.0.1":             {Patch: 1},
		"1.4.0-rc.1":         {Major: 1, Minor: 4, Prerelease: "rc.1"},
		"1.4.0+build.7":      {Major: 1, Minor: 4, Build: "build.7"},
		"1.4.0-beta-2+sha.1": {Major: 1, Minor: 4, Prerelease: "beta-2", Build: "sha.1"},
	}
	for in, want := range ok {
		got, parsed := ParseSemver(in)
		if !parsed || got != want {
			t.Errorf("ParseSemver(%q) = %+v, %v; want %+v", in, got, parsed, want)
		}
	}
	for _, in := range []string{"", "1.4", "1.4.0.1", "01.4.0", "1.4.x", "1.4.0-", "1.4.0-rc..1", "1.4.0-01", "1.4.0+", "abc1234", "2026-12-14", "1.4.0-rc_1"} {
		if _, parsed := ParseSemver(in); parsed {
			t.Errorf("ParseSemver(%q) parsed; want not", in)
		}
	}
}

func TestSemverPrecedence(t *testing.T) {
	// The specification's own example, lowest first.
	order := []string{"1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.1.0", "2.0.0"}
	for i := 0; i+1 < len(order); i++ {
		a, _ := ParseSemver(order[i])
		b, _ := ParseSemver(order[i+1])
		if a.Compare(b) != -1 || b.Compare(a) != 1 {
			t.Errorf("%s should precede %s", order[i], order[i+1])
		}
	}
	a, _ := ParseSemver("1.0.0+a")
	b, _ := ParseSemver("1.0.0+b")
	if a.Compare(b) != 0 {
		t.Error("build metadata must not decide precedence")
	}
}

func entries(t0 time.Time, versions ...string) []Entry {
	out := make([]Entry, len(versions))
	for i, v := range versions {
		out[i] = NewEntry(uuid.New(), v, t0.Add(time.Duration(i)*time.Hour))
	}
	return out
}

func versionsOf(es []Entry) []string {
	out := make([]string, len(es))
	for i, e := range es {
		out[i] = e.Version
	}
	return out
}

func TestSortOrderings(t *testing.T) {
	t0 := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	// First seen in this order: a hotfix of 1.x shipped after 2.0.0.
	es := entries(t0, "1.0.0", "2.0.0", "1.0.1", "abc1234", "2.1.0-rc.1", "2.1.0")
	Sort(es, OrderingTime)
	if got, want := versionsOf(es), []string{"1.0.0", "2.0.0", "1.0.1", "abc1234", "2.1.0-rc.1", "2.1.0"}; !equal(got, want) {
		t.Errorf("time order = %v, want %v", got, want)
	}
	Sort(es, OrderingSemver)
	// abc1234 keeps its time slot (fourth); the parsed versions fill the
	// other slots in version order.
	if got, want := versionsOf(es), []string{"1.0.0", "1.0.1", "2.0.0", "abc1234", "2.1.0-rc.1", "2.1.0"}; !equal(got, want) {
		t.Errorf("semver order = %v, want %v", got, want)
	}
	// Unknown orderings are time.
	Sort(es, "")
	if es[1].Version != "2.0.0" {
		t.Errorf("default ordering should be time, got %v", versionsOf(es))
	}
}

func TestPreviousAndLatest(t *testing.T) {
	t0 := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	es := entries(t0, "1.0.0", "2.0.0", "1.0.1")
	hotfix := es[2].ID
	if p, ok := Previous(es, hotfix, OrderingTime); !ok || p.Version != "2.0.0" {
		t.Errorf("time previous of 1.0.1 = %v %v, want 2.0.0", p.Version, ok)
	}
	if p, ok := Previous(es, hotfix, OrderingSemver); !ok || p.Version != "1.0.0" {
		t.Errorf("semver previous of 1.0.1 = %v %v, want 1.0.0", p.Version, ok)
	}
	Sort(es, OrderingTime)
	if _, ok := Previous(es, es[0].ID, OrderingTime); ok {
		t.Error("the first release has no previous one")
	}
	if l, _ := Latest(es, OrderingSemver); l.Version != "2.0.0" {
		t.Errorf("semver latest = %s, want 2.0.0", l.Version)
	}
	if l, _ := Latest(es, OrderingTime); l.Version != "1.0.1" {
		t.Errorf("time latest = %s, want 1.0.1", l.Version)
	}
	if _, ok := Latest(nil, OrderingTime); ok {
		t.Error("no releases, no latest")
	}
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestNextStage(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	earlier := now.Add(-time.Hour)
	low := StageState{Stage: StageLowAdoption}
	cases := map[string]struct {
		cur        StageState
		t          Traffic
		stage      string
		adoptedAt  *time.Time
		replacedAt *time.Time
	}{
		"canary stays low":            {low, Traffic{Requests: 10, AppRequests: 100}, StageLowAdoption, nil, nil},
		"half of the requests adopts": {low, Traffic{Requests: 50, AppRequests: 100}, StageAdopted, &now, nil},
		"majority of instances adopts": {low, Traffic{Requests: 1, AppRequests: 100, Instances: 3, LiveInstances: 5},
			StageAdopted, &now, nil},
		"exactly half the instances is no majority": {low, Traffic{Requests: 1, AppRequests: 100, Instances: 2, LiveInstances: 4},
			StageLowAdoption, nil, nil},
		"adopted keeps its first time": {StageState{Stage: StageAdopted, AdoptedAt: &earlier}, Traffic{Requests: 90, AppRequests: 100},
			StageAdopted, &earlier, nil},
		"adopted then under 5% is replaced": {StageState{Stage: StageAdopted, AdoptedAt: &earlier}, Traffic{Requests: 4, AppRequests: 100},
			StageReplaced, &earlier, &now},
		"adopted then rolling out is low": {StageState{Stage: StageAdopted, AdoptedAt: &earlier}, Traffic{Requests: 30, AppRequests: 100},
			StageLowAdoption, &earlier, nil},
		"replaced keeps its time": {StageState{Stage: StageReplaced, AdoptedAt: &earlier, ReplacedAt: &earlier}, Traffic{AppRequests: 100},
			StageReplaced, &earlier, &earlier},
		"rollback adopts again": {StageState{Stage: StageReplaced, AdoptedAt: &earlier, ReplacedAt: &earlier}, Traffic{Requests: 80, AppRequests: 100},
			StageAdopted, &earlier, nil},
		"never adopted and quiet stays low": {low, Traffic{AppRequests: 100}, StageLowAdoption, nil, nil},
		"no data keeps the state": {StageState{Stage: StageAdopted, AdoptedAt: &earlier}, Traffic{},
			StageAdopted, &earlier, nil},
	}
	for name, c := range cases {
		got := NextStage(c.cur, c.t, now)
		if got.Stage != c.stage || !sameTime(got.AdoptedAt, c.adoptedAt) || !sameTime(got.ReplacedAt, c.replacedAt) {
			t.Errorf("%s: got %s adopted %v replaced %v; want %s %v %v", name, got.Stage, got.AdoptedAt, got.ReplacedAt, c.stage, c.adoptedAt, c.replacedAt)
		}
	}
	if s := (Traffic{Requests: 150, AppRequests: 100}).Share(); s != 1 {
		t.Errorf("share is capped at 1, got %v", s)
	}
}

type fakeStore struct {
	mu    sync.Mutex
	calls []db.TouchReleaseParams
	err   error
}

func (f *fakeStore) TouchRelease(_ context.Context, arg db.TouchReleaseParams) (db.TouchReleaseRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, arg)
	return db.TouchReleaseRow{ReleaseID: uuid.New(), Created: len(f.calls) == 1}, f.err
}

func newTestRegistry(store RegistryStore, now *time.Time) *Registry {
	r := NewRegistry(store, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	r.run = func(f func()) { f() } // synchronous for tests
	r.now = func() time.Time { return *now }
	return r
}

func TestRegistryThrottlesPerKeyAndMinute(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{}
	r := newTestRegistry(store, &now)
	project, app := uuid.New(), uuid.New()
	s := Sighting{AppID: app, Environment: "production", Version: "v1.4.0", Commit: "abc1234"}
	r.Seen(project, []Sighting{s, s})
	r.Seen(project, []Sighting{s})
	if len(store.calls) != 1 {
		t.Fatalf("writes = %d, want 1 (throttled)", len(store.calls))
	}
	c := store.calls[0]
	if c.Source != SourceSDK || *c.AppID != app || c.Commit != "abc1234" || c.DeployedAt != nil {
		t.Errorf("unexpected write %+v", c)
	}
	if c.SemverMajor == nil || *c.SemverMajor != 1 || *c.SemverMinor != 4 {
		t.Errorf("semver columns not parsed: %+v", c)
	}
	// Another environment or release is its own key.
	r.Seen(project, []Sighting{{AppID: app, Environment: "staging", Version: "v1.4.0"}, {AppID: app, Environment: "production", Version: "v1.5.0"}})
	if len(store.calls) != 3 {
		t.Fatalf("writes = %d, want 3", len(store.calls))
	}
	now = now.Add(SeenInterval)
	r.Seen(project, []Sighting{s})
	if len(store.calls) != 4 {
		t.Fatalf("writes = %d, want 4 after the interval", len(store.calls))
	}
	if got := testutil.ToFloat64(r.created); got != 1 {
		t.Errorf("created = %v, want 1", got)
	}
}

func TestRegistryDeploysAreNotThrottled(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{}
	r := newTestRegistry(store, &now)
	project := uuid.New()
	deployed := now.Add(-10 * time.Minute)
	d := Sighting{Environment: "production", Version: "build-881", DeployedAt: deployed, Source: SourceDeploy}
	r.Seen(project, []Sighting{{Environment: "production", Version: "build-881"}})
	r.Seen(project, []Sighting{d})
	if len(store.calls) != 2 {
		t.Fatalf("writes = %d, want 2", len(store.calls))
	}
	c := store.calls[1]
	if c.AppID != nil || c.Source != SourceDeploy || c.DeployedAt == nil || !c.DeployedAt.Equal(deployed) || !c.SeenAt.Equal(deployed) {
		t.Errorf("deploy write = %+v", c)
	}
	if c.SemverMajor != nil {
		t.Error("a build name is not semver")
	}
}

func TestRegistrySkipsUnusableAndRetriesFailures(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	store := &fakeStore{err: errors.New("down")}
	r := newTestRegistry(store, &now)
	project := uuid.New()
	long := make([]byte, MaxVersionChars+1)
	for i := range long {
		long[i] = 'a'
	}
	r.Seen(project, []Sighting{{Environment: "production"}, {Environment: "production", Version: string(long)}, {Version: "1.0.0"}})
	if len(store.calls) != 0 {
		t.Fatalf("unusable sightings written: %d", len(store.calls))
	}
	if got := testutil.ToFloat64(r.invalid); got != 1 {
		t.Errorf("invalid = %v, want 1", got)
	}
	s := Sighting{Environment: "production", Version: "1.0.0"}
	r.Seen(project, []Sighting{s})
	r.Seen(project, []Sighting{s}) // the failure cleared the throttle
	if len(store.calls) != 2 {
		t.Fatalf("writes = %d, want 2 (a failed write is retried)", len(store.calls))
	}
	if got := testutil.ToFloat64(r.failures); got != 2 {
		t.Errorf("failures = %v, want 2", got)
	}
}

func TestValidate(t *testing.T) {
	in := Input{Version: "  v1.0.0 ", Commits: []Commit{
		{SHA: "aaaa111", Files: []File{{Path: "a.go", Change: "m"}, {Path: "b.go"}}},
		{SHA: "bbbb222"},
	}}
	if err := Validate(&in); err != nil {
		t.Fatal(err)
	}
	if in.Version != "v1.0.0" || in.Commit != "aaaa111" || in.Commits[0].Files[0].Change != "M" || in.Commits[0].Files[1].Change != "M" {
		t.Errorf("not normalised: %+v", in)
	}
	bad := []Input{
		{},
		{Version: string(make([]byte, 129))},
		{Version: "1", Commits: []Commit{{SHA: "ab"}}},
		{Version: "1", Commits: []Commit{{SHA: "abcd"}, {SHA: "abcd"}}},
		{Version: "1", Commits: []Commit{{SHA: "abcd", Files: []File{{Path: "x", Change: "Q"}}}}},
		{Version: "1", Commits: []Commit{{SHA: "abcd", Files: []File{{Change: "A"}}}}},
		{Version: "1", Commits: make([]Commit, MaxCommits+1)},
		{Version: "1", Commits: []Commit{{SHA: "abcd", Files: make([]File, MaxFilesPerCommit+1)}}},
	}
	for i, b := range bad {
		if err := Validate(&b); !errors.Is(err, ErrInvalid) {
			t.Errorf("bad[%d]: err = %v, want ErrInvalid", i, err)
		}
	}
}
