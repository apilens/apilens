//go:build integration

package issues_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
	"github.com/apilens/apilens/internal/testutil"
)

type fixture struct {
	ctx     context.Context
	pool    *pgxpool.Pool
	conn    driver.Conn
	seed    bootstrap.Result
	now     time.Time
	upkeep  *issues.Upkeep
	inserts pipeline.Inserters
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{ctx: ctx, pool: pool, conn: conn, seed: seed, inserts: pipeline.ClickHouseInserters(conn),
		now: time.Now().UTC().Truncate(time.Minute)}
	f.upkeep = issues.New(pool, conn, logger, issues.Options{Now: func() time.Time { return f.now }, Settle: time.Minute})
	return f
}

const pyTrace = "Traceback (most recent call last):\n  File \"/app/orders.py\", line 42, in load\n    raise KeyError(order_id)\nKeyError: 'x'"

// exception is a stamped exception log, as ingest writes it.
func (f *fixture) exception(env, message, payload string, at time.Time, consumer string) pipeline.LogRow {
	return pipeline.LogRow{
		ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, Environment: env, Timestamp: at, Level: "ERROR",
		Message: message, LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500,
		ConsumerID: consumer, Payload: payload,
		Fingerprint: fingerprint.OfLog(message, payload, ""), FingerprintVersion: fingerprint.Version,
		Frames: stacktrace.Parse(payload).JSON(),
	}
}

func (f *fixture) insert(t *testing.T, rows ...pipeline.LogRow) {
	t.Helper()
	if err := f.inserts.Logs(f.ctx, rows); err != nil {
		t.Fatal(err)
	}
}

type issueRow struct {
	ID                  uuid.UUID
	Title, Status, Culp string
	First, Last         time.Time
}

func (f *fixture) issues(t *testing.T) []issueRow {
	t.Helper()
	rows, err := f.pool.Query(f.ctx, `SELECT id, title, status, culprit, first_seen, last_seen FROM issues ORDER BY first_seen`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []issueRow
	for rows.Next() {
		var r issueRow
		if err := rows.Scan(&r.ID, &r.Title, &r.Status, &r.Culp, &r.First, &r.Last); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func (f *fixture) envCounts(t *testing.T, issue uuid.UUID) map[string]int64 {
	t.Helper()
	rows, err := f.pool.Query(f.ctx, `SELECT environment, occurrences FROM issue_environment_counts WHERE issue_id = $1`, issue)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var env string
		var n int64
		if err := rows.Scan(&env, &n); err != nil {
			t.Fatal(err)
		}
		out[env] = n
	}
	return out
}

func (f *fixture) run(t *testing.T) {
	t.Helper()
	if err := f.upkeep.Run(f.ctx); err != nil {
		t.Fatal(err)
	}
}

func TestUpkeepCreatesAnIssueAndUpdatesItOnTheNextRun(t *testing.T) {
	f := newFixture(t)
	m := func(minutesAgo int) time.Time { return f.now.Add(-time.Duration(minutesAgo) * time.Minute) }
	f.insert(t,
		f.exception("production", "KeyError: order 1 not found", pyTrace, m(10).Add(5*time.Second), "alice"),
		f.exception("production", "KeyError: order 2 not found", pyTrace, m(10).Add(20*time.Second), "bob"),
		f.exception("production", "KeyError: order 3 not found", pyTrace, m(9), ""),
		// The same Fingerprint in staging is the same Issue.
		f.exception("staging", "KeyError: order 4 not found", pyTrace, m(8), "alice"),
		f.exception("staging", "KeyError: order 5 not found", pyTrace, m(8).Add(time.Second), "alice"),
	)
	f.run(t)

	got := f.issues(t)
	if len(got) != 1 {
		t.Fatalf("issues = %+v, want one across both environments", got)
	}
	is := got[0]
	if is.Status != "unresolved" || is.Culp != "/app/orders.py:load" || is.Title == "" {
		t.Errorf("issue = %+v", is)
	}
	if !is.First.Equal(m(10)) || !is.Last.Equal(m(8)) {
		t.Errorf("first/last seen = %s / %s, want %s / %s", is.First, is.Last, m(10), m(8))
	}
	if c := f.envCounts(t, is.ID); len(c) != 2 || c["production"] != 3 || c["staging"] != 2 {
		t.Errorf("per-environment counts = %v", c)
	}

	f.run(t) // nothing new: nothing counted twice
	if c := f.envCounts(t, is.ID); c["production"] != 3 || c["staging"] != 2 {
		t.Errorf("counts after an idle run = %v", c)
	}

	firstSeen := m(10)
	later := f.now // a minute the first run had not closed yet
	f.insert(t, f.exception("production", "KeyError: order 9 not found", pyTrace, later, "carol"))
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
	got = f.issues(t)
	if len(got) != 1 || got[0].ID != is.ID || !got[0].Last.Equal(later) || !got[0].First.Equal(firstSeen) {
		t.Errorf("after the next run: %+v", got)
	}
	if c := f.envCounts(t, is.ID); c["production"] != 4 || c["staging"] != 2 {
		t.Errorf("counts after the next run = %v", c)
	}
}

func TestAnIssueOutlivesItsRawOccurrences(t *testing.T) {
	f := newFixture(t)
	first := f.now.Add(-30 * time.Minute)
	f.insert(t, f.exception("production", "KeyError: gone", pyTrace, first, "alice"))
	f.run(t)
	before := f.issues(t)
	if len(before) != 1 {
		t.Fatalf("issues = %+v", before)
	}

	for _, q := range []string{"TRUNCATE TABLE api_logs", "TRUNCATE TABLE api_errors_1m", "TRUNCATE TABLE api_errors_1h"} {
		if err := f.conn.Exec(f.ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	f.now = f.now.Add(time.Hour)
	f.run(t)

	after := f.issues(t)
	if len(after) != 1 || after[0].ID != before[0].ID || !after[0].First.Equal(first) {
		t.Fatalf("issue after its occurrences aged out = %+v, want %+v", after, before)
	}
	if c := f.envCounts(t, after[0].ID); c["production"] != 1 {
		t.Errorf("counts = %v", c)
	}
}

func TestBackfillStampsOldRowsWithTheSameGroupsAsReadTimeGrouping(t *testing.T) {
	f := newFixture(t)
	at := f.now.Add(-2 * time.Hour)
	javaTrace := "java.lang.IllegalStateException: boom\n\tat com.shop.orders.OrderService.load(OrderService.java:42)"
	rows := []pipeline.LogRow{
		f.exception("production", "KeyError: order 1 not found", "", at, "alice"),
		f.exception("production", "KeyError: order 22 not found", "", at.Add(time.Second), "bob"),
		f.exception("production", "KeyError: user 3 not found", "", at.Add(2*time.Second), "bob"),
		f.exception("production", "boom a", pyTrace, at.Add(3*time.Second), "alice"),
		f.exception("production", "boom b", pyTrace, at.Add(4*time.Second), ""),
		f.exception("production", "IllegalStateException: boom", javaTrace, at.Add(5*time.Second), "alice"),
	}
	for i := range rows { // written before Fingerprints existed
		rows[i].Fingerprint, rows[i].FingerprintVersion = "", 0
	}
	f.insert(t, rows...)

	if err := f.upkeep.Backfill(f.ctx); err != nil {
		t.Fatal(err)
	}

	// The stored Fingerprints are the ones ingest computes in Go.
	for _, r := range rows {
		var fp string
		var v uint8
		err := f.conn.QueryRow(f.ctx, `SELECT fingerprint, fingerprint_version FROM api_logs WHERE message = ? AND timestamp = ?`, r.Message, r.Timestamp).Scan(&fp, &v)
		if err != nil {
			t.Fatal(err)
		}
		if want := fingerprint.OfLog(r.Message, r.Payload, ""); fp != want || v != fingerprint.Version {
			t.Errorf("%q: stored %s v%d, ingest computes %s", r.Message, fp, v, want)
		}
	}

	// The groups are today's read-time groups: (type, frame or message) as grouped by the SQL.
	sameGroups := func(q string) map[string]int {
		out := map[string]int{}
		cur, err := f.conn.Query(f.ctx, q)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = cur.Close() }()
		for cur.Next() {
			var n uint64
			var members []string
			if err := cur.Scan(&n, &members); err != nil {
				t.Fatal(err)
			}
			out[fmt.Sprint(members)] = int(n)
		}
		return out
	}
	stored := sameGroups(`SELECT count(), arraySort(groupArray(toString(timestamp))) FROM api_logs GROUP BY fingerprint`)
	readTime := sameGroups(fingerprintGroupsSQL)
	if fmt.Sprint(stored) != fmt.Sprint(readTime) || len(stored) != 4 {
		t.Errorf("stored groups %v, read-time groups %v", stored, readTime)
	}

	// The rollups were seeded too, so the first upkeep sees the history.
	var n uint64
	if err := f.conn.QueryRow(f.ctx, `SELECT sum(occurrences) FROM api_errors_1m WHERE project_id = ?`, f.seed.ProjectID).Scan(&n); err != nil || n != 6 {
		t.Errorf("rollup occurrences = %d, %v", n, err)
	}
	f.run(t)
	if got := f.issues(t); len(got) != 4 {
		t.Errorf("issues from history = %+v", got)
	}
	if err := f.upkeep.Backfill(f.ctx); err != nil { // idempotent
		t.Fatal(err)
	}
	if err := f.conn.QueryRow(f.ctx, `SELECT sum(occurrences) FROM api_errors_1m WHERE project_id = ?`, f.seed.ProjectID).Scan(&n); err != nil || n != 6 {
		t.Errorf("rollup occurrences after a second backfill = %d, %v", n, err)
	}
}

var fingerprintGroupsSQL = "SELECT count(), arraySort(groupArray(toString(timestamp))) FROM (" +
	fingerprint.RowsSQL([]string{"timestamp", "message", "payload", "attributes"}, "1") + ") GROUP BY exc_type, exc_key"

type triage struct {
	Status        string
	Regressed     bool
	RegressedAt   *time.Time
	ResolvedAt    *time.Time
	ResolvedBySys bool
	Occurrences   int64
}

func (f *fixture) triage(t *testing.T, id uuid.UUID) triage {
	t.Helper()
	var r triage
	err := f.pool.QueryRow(f.ctx, `SELECT status, regressed, regressed_at, resolved_at, resolved_by_system,
		(SELECT COALESCE(sum(occurrences), 0) FROM issue_environment_counts WHERE issue_id = issues.id) FROM issues WHERE id = $1`, id).
		Scan(&r.Status, &r.Regressed, &r.RegressedAt, &r.ResolvedAt, &r.ResolvedBySys, &r.Occurrences)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (f *fixture) setStatus(t *testing.T, id uuid.UUID, status string) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `UPDATE issues SET status = $2, resolved_at = CASE WHEN $2 = 'resolved' THEN $3::timestamptz END,
		ignored_at = CASE WHEN $2 = 'ignored' THEN $3::timestamptz END WHERE id = $1`, id, status, f.now); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) seedIssue(t *testing.T) uuid.UUID {
	t.Helper()
	f.insert(t, f.exception("production", "KeyError: order 1", pyTrace, f.now.Add(-10*time.Minute), "alice"))
	f.run(t)
	got := f.issues(t)
	if len(got) != 1 {
		t.Fatalf("issues = %+v", got)
	}
	return got[0].ID
}

func TestAResolvedIssueSeenAgainRegresses(t *testing.T) {
	f := newFixture(t)
	id := f.seedIssue(t)
	f.setStatus(t, id, "resolved")
	resolvedAt := f.now

	next := resolvedAt.Add(time.Minute)
	f.insert(t, f.exception("production", "KeyError: order 2", pyTrace, next, "bob"))
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)

	got := f.triage(t, id)
	if got.Status != "unresolved" || !got.Regressed || got.RegressedAt == nil || !got.RegressedAt.Equal(next) {
		t.Errorf("after reoccurring: %+v, want unresolved, regressed at %s", got, next)
	}
}

func TestAResolvedIssueStaysResolvedWithoutNewOccurrences(t *testing.T) {
	f := newFixture(t)
	id := f.seedIssue(t)
	f.setStatus(t, id, "resolved")
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
	if got := f.triage(t, id); got.Status != "resolved" || got.Regressed {
		t.Errorf("idle: %+v", got)
	}
}

func TestAnIgnoredIssueKeepsCountingAndStaysIgnored(t *testing.T) {
	f := newFixture(t)
	id := f.seedIssue(t)
	f.setStatus(t, id, "ignored")
	f.insert(t, f.exception("production", "KeyError: order 2", pyTrace, f.now.Add(time.Minute), "bob"),
		f.exception("production", "KeyError: order 3", pyTrace, f.now.Add(2*time.Minute), "bob"))
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
	if got := f.triage(t, id); got.Status != "ignored" || got.Regressed || got.Occurrences != 3 {
		t.Errorf("ignored issue: %+v, want ignored, not regressed, 3 occurrences", got)
	}
}

func TestAnIssueIdleFor14DaysIsResolvedBySystem(t *testing.T) {
	f := newFixture(t)
	other := "Traceback (most recent call last):\n  File \"/app/cart.py\", line 7, in add\n    raise ValueError()\nValueError: x"
	f.insert(t,
		f.exception("production", "KeyError: order 1", pyTrace, f.now.Add(-10*time.Minute), "alice"),
		f.exception("production", "ValueError: other", other, f.now.Add(-9*time.Minute), "alice"))
	f.run(t)
	var id, idle uuid.UUID
	if err := f.pool.QueryRow(f.ctx, `SELECT id FROM issues WHERE title LIKE 'KeyError%'`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if err := f.pool.QueryRow(f.ctx, `SELECT id FROM issues WHERE title LIKE 'ValueError%'`).Scan(&idle); err != nil {
		t.Fatal(err)
	}
	f.setStatus(t, id, "ignored")

	f.now = f.now.Add(13 * 24 * time.Hour)
	f.run(t)
	if got := f.triage(t, idle); got.Status != "unresolved" {
		t.Fatalf("after 13 idle days: %+v", got)
	}

	f.now = f.now.Add(2 * 24 * time.Hour)
	f.run(t)
	got := f.triage(t, idle)
	if got.Status != "resolved" || !got.ResolvedBySys || got.ResolvedAt == nil || !got.ResolvedAt.Equal(f.now) {
		t.Errorf("after 15 idle days: %+v, want resolved by the system at %s", got, f.now)
	}
	if got := f.triage(t, id); got.Status != "ignored" {
		t.Errorf("ignored issue after 15 idle days: %+v, want still ignored", got)
	}
}

func withRelease(r pipeline.LogRow, release string) pipeline.LogRow {
	r.Release = release
	return r
}

func (f *fixture) releases(t *testing.T, id uuid.UUID) (first, regressedIn *string) {
	t.Helper()
	if err := f.pool.QueryRow(f.ctx, `SELECT first_seen_release, regressed_in_release FROM issues WHERE id = $1`, id).Scan(&first, &regressedIn); err != nil {
		t.Fatal(err)
	}
	return first, regressedIn
}

func eq(p *string, want string) bool { return p != nil && *p == want }

func TestAnIssueRemembersTheReleasesItAppearedAndRegressedIn(t *testing.T) {
	f := newFixture(t)
	f.insert(t,
		withRelease(f.exception("production", "KeyError: order 1", pyTrace, f.now.Add(-10*time.Minute), "alice"), "v4"),
		withRelease(f.exception("production", "KeyError: order 2", pyTrace, f.now.Add(-9*time.Minute), "alice"), "v5"))
	f.run(t)
	id := f.issues(t)[0].ID
	if first, regressed := f.releases(t, id); !eq(first, "v4") || regressed != nil {
		t.Fatalf("first-seen release = %v, regressed in = %v, want v4 and none", first, regressed)
	}

	f.setStatus(t, id, "resolved")
	f.insert(t,
		withRelease(f.exception("production", "KeyError: order 3", pyTrace, f.now.Add(time.Minute), "bob"), "v6"),
		withRelease(f.exception("production", "KeyError: order 4", pyTrace, f.now.Add(2*time.Minute), "bob"), "v7"))
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
	if first, regressed := f.releases(t, id); !eq(first, "v4") || !eq(regressed, "v6") {
		t.Fatalf("first-seen release = %v, regressed in = %v, want v4 and v6", first, regressed)
	}

	// Triage clears the Regression and its Release; a later Regression names its own.
	f.setStatus(t, id, "resolved")
	if _, err := f.pool.Exec(f.ctx, `UPDATE issues SET regressed = false, regressed_at = NULL, regressed_in_release = NULL WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	f.insert(t, withRelease(f.exception("production", "KeyError: order 5", pyTrace, f.now.Add(time.Minute), "bob"), "v8"))
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
	if first, regressed := f.releases(t, id); !eq(first, "v4") || !eq(regressed, "v8") {
		t.Fatalf("second Regression: first %v, regressed in %v, want v4 and v8", first, regressed)
	}
}

func TestAnAppWithoutReleasesGivesNeitherAndNoError(t *testing.T) {
	f := newFixture(t)
	id := f.seedIssue(t)
	f.setStatus(t, id, "resolved")
	f.insert(t, f.exception("production", "KeyError: order 2", pyTrace, f.now.Add(time.Minute), "bob"))
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
	if got := f.triage(t, id); !got.Regressed {
		t.Fatalf("not regressed: %+v", got)
	}
	if first, regressed := f.releases(t, id); first != nil || regressed != nil {
		t.Fatalf("releases = %v, %v, want none", first, regressed)
	}
}

// storedStack is the representative stack kept on the Issue.
func (f *fixture) storedStack(t *testing.T, issue uuid.UUID) stacktrace.Stack {
	t.Helper()
	var raw []byte
	if err := f.pool.QueryRow(f.ctx, `SELECT stack_frames FROM issues WHERE id = $1`, issue).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var s stacktrace.Stack
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("stack_frames %q: %v", raw, err)
	}
	return s
}

func TestIssueKeepsTheLatestOccurrencesFramesAfterItsLogsExpire(t *testing.T) {
	f := newFixture(t)
	older := "Traceback (most recent call last):\n  File \"/app/orders.py\", line 40, in load\n    raise KeyError(order_id)\nKeyError: 'x'"
	newer := "Traceback (most recent call last):\n  File \"/app/orders.py\", line 99, in load\n    raise KeyError(order_id)\nKeyError: 'x'"
	f.insert(t,
		f.exception("production", "KeyError: 1", older, f.now.Add(-20*time.Minute), "alice"),
		f.exception("production", "KeyError: 2", newer, f.now.Add(-10*time.Minute), "alice"),
	)
	f.run(t)
	is := f.issues(t)[0]
	if s := f.storedStack(t, is.ID); s.TopInApp() == nil || s.TopInApp().Line != 99 {
		t.Fatalf("representative stack = %+v, want the latest occurrence's (line 99)", s)
	}

	for _, q := range []string{"TRUNCATE TABLE api_logs", "TRUNCATE TABLE api_errors_1m", "TRUNCATE TABLE api_errors_1h"} {
		if err := f.conn.Exec(f.ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	f.now = f.now.Add(time.Hour)
	f.run(t)
	if s := f.storedStack(t, is.ID); s.TopInApp() == nil || s.TopInApp().Line != 99 {
		t.Fatalf("stack after the logs expired = %+v", s)
	}

	later := "Traceback (most recent call last):\n  File \"/app/orders.py\", line 120, in load\n    raise KeyError(order_id)\nKeyError: 'x'"
	f.insert(t, f.exception("production", "KeyError: 3", later, f.now, "alice"))
	f.now = f.now.Add(5 * time.Minute)
	f.run(t)
	if s := f.storedStack(t, is.ID); s.TopInApp() == nil || s.TopInApp().Line != 120 {
		t.Fatalf("stack after a newer occurrence = %+v, want line 120", s)
	}
}

// TestRepresentativeStackIsSourceMappedWhenWritten: a minified occurrence
// whose map was uploaded is stored on the Issue at its original frames, while
// its raw log keeps the minified ones.
func TestRepresentativeStackIsSourceMappedWhenWritten(t *testing.T) {
	f := newFixture(t)
	const debugID = "85314830-023f-4cf1-a267-535f4e37bb17"
	const file = "/app/dist/orders.min.js"
	raw, err := os.ReadFile("../sourcemaps/testdata/orders.min.js.map")
	if err != nil {
		t.Fatal(err)
	}
	if err := sourcemaps.NewStore(f.conn).Put(f.ctx, f.seed.ProjectID, debugID, raw, f.now); err != nil {
		t.Fatal(err)
	}
	minified := "Error: order not found\n    at u (" + file + ":1:509)\n    at h (" + file + ":1:561)"
	row := f.exception("production", "Error: order not found", minified, f.now.Add(-10*time.Minute), "alice")
	stack := stacktrace.Parse(minified)
	stack.AttachDebugIDs(map[string]string{file: debugID})
	row.Frames = stack.JSON()
	f.insert(t, row)
	f.run(t)

	top := f.storedStack(t, f.issues(t)[0].ID).Exceptions[0].Frames[0]
	if top.File != "../orders.ts" || top.Line != 3 || top.Function != "loadOrder" || !top.SourceMapped {
		t.Fatalf("stored frame = %+v, want the original frame", top)
	}
	var frames string
	if err := f.conn.QueryRow(f.ctx, `SELECT frames FROM api_logs WHERE project_id = ?`, f.seed.ProjectID).Scan(&frames); err != nil || !strings.Contains(frames, file) {
		t.Fatalf("raw frames %q (%v), want the log row untouched", frames, err)
	}
}
