package issues

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/apilens/apilens/internal/features/releases"
)

// Issues know releases (ADR 0026). An Issue is one app's, and a release is a
// version of one app, so every release an Issue names is a version of its own
// app, ordered by the project's release ordering (time or semver).
//
// How an Issue was resolved decides what brings it back:
//
//	now           any occurrence after the minute it was resolved (also the
//	              14-day auto-resolve, and Issues resolved before resolutions
//	              existed, whose resolution is none)
//	next_release  an occurrence in a release ordered after resolved_in_release,
//	              the app's latest release when it was resolved; with no
//	              release then, an occurrence in any release
//	in_release    an occurrence in a release ordered after the one named; an
//	              occurrence in that release itself does not
//	in_commit     nothing until a release whose commits hold the sha is seen;
//	              that release becomes resolved_in_release, and then an
//	              occurrence in a release ordered after it
//
// An occurrence that names no release counts as older code: it never brings
// back an Issue resolved by release.

// Resolutions of an Issue (issues.resolution).
const (
	ResolutionNone        = "none"
	ResolutionNow         = "now"
	ResolutionNextRelease = "next_release"
	ResolutionInRelease   = "in_release"
	ResolutionInCommit    = "in_commit"
)

// ByRelease reports whether resolution is decided by release order rather
// than by time.
func ByRelease(resolution string) bool {
	switch resolution {
	case ResolutionNextRelease, ResolutionInRelease, ResolutionInCommit:
		return true
	}
	return false
}

// commitPattern is a commit sha or its prefix as a person types it.
var commitPattern = regexp.MustCompile(`^[0-9a-f]{4,64}$`)

// NormalizeCommit lowercases and trims sha; false when it is not 4 to 64 hex
// digits.
func NormalizeCommit(sha string) (string, bool) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	return sha, commitPattern.MatchString(sha)
}

// Order is the release order of one app: each version's place, oldest first.
type Order struct {
	pos      map[string]int
	versions []string
	ordering string
}

// NewOrder places es (which it sorts) in ordering.
func NewOrder(es []releases.Entry, ordering string) Order {
	releases.Sort(es, ordering)
	o := Order{pos: make(map[string]int, len(es)), versions: make([]string, len(es)), ordering: ordering}
	for i, e := range es {
		o.pos[e.Version] = i
		o.versions[i] = e.Version
	}
	return o
}

// Ordering is the project's release ordering the Order was built in.
func (o Order) Ordering() string { return o.ordering }

// Newest is the app's newest release; "" when it has none.
func (o Order) Newest() string {
	if len(o.versions) == 0 {
		return ""
	}
	return o.versions[len(o.versions)-1]
}

// Before is the release right before version; "" when version is the first
// or not a release of the app.
func (o Order) Before(version string) string {
	if i, ok := o.pos[version]; ok && i > 0 {
		return o.versions[i-1]
	}
	return ""
}

// Known reports whether version is one of the app's releases.
func (o Order) Known(version string) bool {
	_, ok := o.pos[version]
	return ok
}

// Compare orders a and b: negative when a comes before b. A version the
// releases table does not hold yet (the registry writes it off the request
// path, so data can name a version a moment before its row exists) is the
// newest: after every known version. Two unknown versions compare by name.
func (o Order) Compare(a, b string) int {
	pa, okA := o.pos[a]
	pb, okB := o.pos[b]
	switch {
	case okA && okB:
		return pa - pb
	case okA:
		return -1
	case okB:
		return 1
	}
	return strings.Compare(a, b)
}

// Latest is the newest of versions in o; "" when versions is empty.
func (o Order) Latest(versions ...string) string {
	latest := ""
	for _, v := range versions {
		if v != "" && (latest == "" || o.Compare(v, latest) > 0) {
			latest = v
		}
	}
	return latest
}

// Resolved is how a resolved Issue was resolved.
type Resolved struct {
	// Resolution is one of the Resolution constants.
	Resolution string
	// At is when it was resolved.
	At time.Time
	// Release is resolved_in_release: the release it was resolved in or
	// after; "" when unknown (next_release with no release yet, in_commit
	// before a release with the commit was seen).
	Release string
}

// Regresses reports whether occurrences in release (empty: the occurrences
// named none), the latest of them in the minute last, bring back an Issue
// resolved as r, in the app's release order o. Occurrences in or before the
// minute it was resolved never do.
func Regresses(r Resolved, release string, last time.Time, o Order) bool {
	if !last.After(r.At.Truncate(time.Minute)) {
		return false
	}
	switch r.Resolution {
	case ResolutionNextRelease:
		if release == "" {
			return false
		}
		return r.Release == "" || o.Compare(release, r.Release) > 0
	case ResolutionInRelease, ResolutionInCommit:
		if release == "" || r.Release == "" {
			return false
		}
		return o.Compare(release, r.Release) > 0
	default: // now, and none for Issues resolved before resolutions existed
		return true
	}
}

// querier is the part of a pool or transaction the release reads use.
type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// AppOrder reads the release order of an app of project.
func AppOrder(ctx context.Context, q querier, project, app uuid.UUID) (Order, error) {
	var ordering string
	if err := q.QueryRow(ctx, `SELECT release_ordering FROM projects WHERE id = $1`, project).Scan(&ordering); err != nil {
		return Order{}, fmt.Errorf("release ordering: %w", err)
	}
	return appOrder(ctx, q, project, app, ordering)
}

func appOrder(ctx context.Context, q querier, project, app uuid.UUID, ordering string) (Order, error) {
	rows, err := q.Query(ctx, `
		SELECT id, version, first_seen, semver_major, semver_minor, semver_patch, semver_prerelease, semver_build
		FROM releases WHERE project_id = $1 AND app_id = $2`, project, app)
	if err != nil {
		return Order{}, fmt.Errorf("app releases: %w", err)
	}
	defer rows.Close()
	var es []releases.Entry
	for rows.Next() {
		var e releases.Entry
		var major, minor, patch *int64
		var pre, build string
		if err := rows.Scan(&e.ID, &e.Version, &e.FirstSeen, &major, &minor, &patch, &pre, &build); err != nil {
			return Order{}, fmt.Errorf("app releases: %w", err)
		}
		e.Semver, e.Parsed = releases.FromColumns(major, minor, patch, pre, build)
		es = append(es, e)
	}
	if err := rows.Err(); err != nil {
		return Order{}, fmt.Errorf("app releases: %w", err)
	}
	return NewOrder(es, ordering), nil
}

// LatestRelease is the app's newest release in the project's ordering; ""
// when it has none.
func LatestRelease(ctx context.Context, q querier, project, app uuid.UUID) (string, error) {
	o, err := AppOrder(ctx, q, project, app)
	if err != nil {
		return "", err
	}
	return o.Newest(), nil
}

// ReleaseWithCommit is the app's first release, in the project's ordering,
// whose head commit or commits (release_commits) start with sha; "" when no
// release holds it yet.
func ReleaseWithCommit(ctx context.Context, q querier, project, app uuid.UUID, sha string) (string, error) {
	o, err := AppOrder(ctx, q, project, app)
	if err != nil {
		return "", err
	}
	return releaseWithCommit(ctx, q, project, app, sha, o)
}

func releaseWithCommit(ctx context.Context, q querier, project, app uuid.UUID, sha string, o Order) (string, error) {
	rows, err := q.Query(ctx, `
		SELECT r.version FROM releases r
		WHERE r.project_id = $1 AND r.app_id = $2
		  AND (starts_with(lower(r.commit), $3)
		       OR EXISTS (SELECT 1 FROM release_commits c WHERE c.release_id = r.id AND starts_with(lower(c.sha), $3)))`,
		project, app, sha)
	if err != nil {
		return "", fmt.Errorf("release with commit: %w", err)
	}
	versions, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", fmt.Errorf("release with commit: %w", err)
	}
	first := ""
	for _, v := range versions {
		if first == "" || o.Compare(v, first) < 0 {
			first = v
		}
	}
	return first, nil
}

// resolveCommits gives every Issue of project resolved in a commit, whose
// commit has since shipped, the first release that holds it.
func (u *Upkeep) resolveCommits(ctx context.Context, project uuid.UUID) error {
	rows, err := u.pool.Query(ctx, `
		SELECT id, app_id, resolved_in_commit FROM issues
		WHERE project_id = $1 AND status = 'resolved' AND resolution = 'in_commit' AND resolved_in_release IS NULL AND resolved_in_commit IS NOT NULL`, project)
	if err != nil {
		return fmt.Errorf("issues: commits awaiting a release: %w", err)
	}
	type pending struct {
		id, app uuid.UUID
		sha     string
	}
	waiting, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (pending, error) {
		var p pending
		return p, r.Scan(&p.id, &p.app, &p.sha)
	})
	if err != nil {
		return fmt.Errorf("issues: commits awaiting a release: %w", err)
	}
	for _, p := range waiting {
		version, err := ReleaseWithCommit(ctx, u.pool, project, p.app, p.sha)
		if err != nil {
			return fmt.Errorf("issues: %w", err)
		}
		if version == "" {
			continue
		}
		if _, err := u.pool.Exec(ctx, `
			UPDATE issues SET resolved_in_release = $2, updated_at = now()
			WHERE id = $1 AND resolution = 'in_commit' AND resolved_in_release IS NULL`, p.id, version); err != nil {
			return fmt.Errorf("issues: resolve in commit: %w", err)
		}
	}
	return nil
}

// releaseGroup is an Issue's occurrences in one release over the upkeep
// window, every environment together.
type releaseGroup struct {
	release     string
	occurrences uint64
	first, last time.Time
}

// releaseGroups reads the occurrences per Fingerprint and release over
// [from, upTo) from the release error rollup; occurrences that named no
// release are left out.
func (u *Upkeep) releaseGroups(ctx context.Context, project uuid.UUID, from, upTo time.Time) (map[identity][]releaseGroup, error) {
	rows, err := u.ch.Query(ctx, `
		SELECT app_id, fingerprint, fingerprint_version, release, sum(occurrences), min(bucket), max(bucket)
		FROM api_release_errors_1m
		WHERE project_id = ? AND release != '' AND source IN ('exception', 'response') AND bucket >= ? AND bucket < ?
		GROUP BY app_id, fingerprint, fingerprint_version, release`, project, from, upTo)
	if err != nil {
		return nil, fmt.Errorf("read release rollups: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[identity][]releaseGroup{}
	for rows.Next() {
		var k identity
		var g releaseGroup
		if err := rows.Scan(&k.app, &k.fingerprint, &k.version, &g.release, &g.occurrences, &g.first, &g.last); err != nil {
			return nil, fmt.Errorf("read release rollups: %w", err)
		}
		g.first, g.last = g.first.UTC(), g.last.UTC()
		out[k] = append(out[k], g)
	}
	return out, rows.Err()
}

// orders caches the release order of each app of one project for one upkeep.
type orders struct {
	q        querier
	project  uuid.UUID
	ordering string
	byApp    map[uuid.UUID]Order
}

func (o *orders) of(ctx context.Context, app uuid.UUID) (Order, error) {
	if ord, ok := o.byApp[app]; ok {
		return ord, nil
	}
	if o.ordering == "" {
		if err := o.q.QueryRow(ctx, `SELECT release_ordering FROM projects WHERE id = $1`, o.project).Scan(&o.ordering); err != nil {
			return Order{}, fmt.Errorf("release ordering: %w", err)
		}
	}
	ord, err := appOrder(ctx, o.q, o.project, app, o.ordering)
	if err != nil {
		return Order{}, err
	}
	o.byApp[app] = ord
	return ord, nil
}

// releaseState is what the release pass reads of an Issue.
type releaseState struct {
	status, resolution        string
	resolvedAt                *time.Time
	resolvedIn, first, latest *string
	firstSeen                 time.Time
}

// applyReleases moves an Issue's first and last release with its
// occurrences in releases this window (groups), and brings a resolved Issue
// back when they regress it (see Regresses). last is the Issue's latest
// occurrence this window in any release or none; from is the window's start.
func applyReleases(ctx context.Context, tx pgx.Tx, ords *orders, id, app uuid.UUID, groups []releaseGroup, last, from time.Time) error {
	var st releaseState
	if err := tx.QueryRow(ctx, `
		SELECT status, resolution, resolved_at, resolved_in_release, first_release, last_release, first_seen FROM issues WHERE id = $1`, id).
		Scan(&st.status, &st.resolution, &st.resolvedAt, &st.resolvedIn, &st.first, &st.latest, &st.firstSeen); err != nil {
		return err
	}
	if len(groups) == 0 && (st.status != "resolved" || st.resolvedAt == nil) {
		return nil
	}
	o, err := ords.of(ctx, app)
	if err != nil {
		return err
	}
	first, latest := deref(st.first), deref(st.latest)
	// The first release is set once, and only for an Issue first seen in this
	// window: an older Issue's first occurrences named no release.
	if first == "" && !st.firstSeen.Before(from) {
		var at time.Time
		for _, g := range groups {
			if first == "" || g.first.Before(at) || (g.first.Equal(at) && o.Compare(g.release, first) < 0) {
				first, at = g.release, g.first
			}
		}
	}
	for _, g := range groups {
		latest = o.Latest(latest, g.release)
	}

	var regressedAt time.Time
	regressedIn := ""
	if st.status == "resolved" && st.resolvedAt != nil {
		r := Resolved{Resolution: st.resolution, At: *st.resolvedAt, Release: deref(st.resolvedIn)}
		if !ByRelease(r.Resolution) {
			if Regresses(r, "", last, o) {
				regressedAt = last
				for _, g := range groups {
					if g.last.After(r.At.Truncate(time.Minute)) {
						regressedIn = o.Latest(regressedIn, g.release)
					}
				}
			}
		} else {
			for _, g := range groups {
				if Regresses(r, g.release, g.last, o) {
					regressedIn = o.Latest(regressedIn, g.release)
					if g.last.After(regressedAt) {
						regressedAt = g.last
					}
				}
			}
		}
	}
	if _, err := tx.Exec(ctx, `
		UPDATE issues SET first_release = NULLIF($2, ''), last_release = NULLIF($3, ''), updated_at = now() WHERE id = $1`,
		id, first, latest); err != nil {
		return err
	}
	if regressedAt.IsZero() {
		return nil
	}
	// A regression unresolves the Issue, flags it with the minute and release
	// it came back in, and forgets how it had been resolved.
	_, err = tx.Exec(ctx, `
		UPDATE issues SET status = 'unresolved', regressed = true, regressed_at = $2, regressed_in_release = NULLIF($3, ''),
			resolution = 'none', resolved_in_release = NULL, resolved_in_commit = NULL,
			resolved_at = NULL, resolved_by = NULL, resolved_by_system = false, updated_at = now()
		WHERE id = $1 AND status = 'resolved'`, id, regressedAt.UTC(), regressedIn)
	return err
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
