//go:build integration

package issues_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/pipeline"
)

// response is an error response as ingest stamps it.
func (f *fixture) response(env string, status int, body string, at time.Time) pipeline.RequestRow {
	return pipeline.RequestRow{
		ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, Environment: env, Timestamp: at,
		Method: "POST", Path: "/uploads", RawPath: "/uploads", StatusCode: uint16(status), ResponsePayload: body,
		Sampled: true, Fingerprint: fingerprint.Response(uint16(status), body), FingerprintVersion: fingerprint.Version,
	}
}

func (f *fixture) insertRequests(t *testing.T, rows ...pipeline.RequestRow) {
	t.Helper()
	if err := f.inserts.Requests(f.ctx, rows); err != nil {
		t.Fatal(err)
	}
}

type responseIssue struct {
	ID          uuid.UUID
	Status      int
	Title       string
	Example     string
	ServerCause *string
	IssueStatus string
}

func (f *fixture) responseIssues(t *testing.T) []responseIssue {
	t.Helper()
	rows, err := f.pool.Query(f.ctx, `SELECT id, status_code, title, example, server_caused, status FROM issues WHERE source = 'response' ORDER BY title`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []responseIssue
	for rows.Next() {
		var r responseIssue
		if err := rows.Scan(&r.ID, &r.Status, &r.Title, &r.Example, &r.ServerCause, &r.IssueStatus); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func (f *fixture) minutesAgo(n int) time.Time { return f.now.Add(-time.Duration(n) * time.Minute) }

func serverCaused(r responseIssue) string {
	if r.ServerCause == nil {
		return ""
	}
	return *r.ServerCause
}

func TestEveryServerErrorResponseBecomesAnIssue(t *testing.T) {
	f := newFixture(t)
	f.insertRequests(t,
		f.response("production", 500, `{"message":"User 123 not found"}`, f.minutesAgo(10)),
		f.response("staging", 500, `{"message":"User 456 not found"}`, f.minutesAgo(9)),
		f.response("production", 502, "", f.minutesAgo(9)),
	)
	f.run(t)

	got := f.responseIssues(t)
	if len(got) != 2 {
		t.Fatalf("issues = %+v, want two", got)
	}
	if got[0].Title != "500 User <n> not found" || got[0].Status != 500 || serverCaused(got[0]) != "" {
		t.Errorf("issue 0 = %+v", got[0])
	}
	if got[0].Example != "User 123 not found" && got[0].Example != "User 456 not found" {
		t.Errorf("example = %q, want one raw message", got[0].Example)
	}
	if got[1].Title != "502" {
		t.Errorf("a response without a body is the status alone: title %q", got[1].Title)
	}
	if n := f.envCounts(t, got[0].ID); n["production"] != 1 || n["staging"] != 1 {
		t.Errorf("User 123 and User 456 are one Issue across environments: counts %v", n)
	}
}

func TestSuggestedServerCausedClientErrorsBecomeIssuesAndOthersDoNot(t *testing.T) {
	f := newFixture(t)
	var rows []pipeline.RequestRow
	for i := 0; i < 5; i++ {
		rows = append(rows,
			f.response("production", 412, `{"message":"Insufficient disk space"}`, f.minutesAgo(10)),
			f.response("production", 401, `{"message":"invalid token"}`, f.minutesAgo(10)),
			f.response("production", 404, "", f.minutesAgo(10)))
	}
	f.insertRequests(t, rows...)
	f.run(t)

	got := f.responseIssues(t)
	if len(got) != 1 {
		t.Fatalf("issues = %+v, want only the 412", got)
	}
	if got[0].Status != 412 || serverCaused(got[0]) != "suggested" || got[0].Title != "412 Insufficient disk space" || got[0].IssueStatus != "unresolved" {
		t.Errorf("issue = %+v", got[0])
	}
}

func TestRejectingAndConfirmingStick(t *testing.T) {
	f := newFixture(t)
	disk := `{"message":"Insufficient disk space"}`
	f.insertRequests(t, f.response("production", 412, disk, f.minutesAgo(10)),
		f.response("production", 401, `{"message":"invalid token"}`, f.minutesAgo(10)))
	f.run(t)
	suggested := f.responseIssues(t)[0]
	user := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'rev@example.com')`, user); err != nil {
		t.Fatal(err)
	}

	id, err := issues.MarkServerCaused(f.ctx, f.pool, f.conn, f.seed.ProjectID, f.seed.AppID, fingerprint.Response(412, disk), issues.Rejected, user, f.now)
	if err != nil || id != suggested.ID {
		t.Fatalf("reject: %v, issue %s want %s", err, id, suggested.ID)
	}
	got := f.responseIssues(t)[0]
	if serverCaused(got) != "rejected" || got.IssueStatus != "ignored" {
		t.Fatalf("after reject: %+v, want rejected and ignored", got)
	}
	// More occurrences and later runs never suggest it again.
	f.insertRequests(t, f.response("production", 412, disk, f.minutesAgo(5)))
	f.now = f.now.Add(10 * time.Minute)
	f.run(t)
	if got := f.responseIssues(t)[0]; serverCaused(got) != "rejected" || got.IssueStatus != "ignored" {
		t.Fatalf("after another run: %+v", got)
	}

	// A person marks a 4xx fingerprint that has no Issue yet.
	invalid := fingerprint.Response(401, `{"message":"invalid token"}`)
	id, err = issues.MarkServerCaused(f.ctx, f.pool, f.conn, f.seed.ProjectID, f.seed.AppID, invalid, issues.Confirmed, user, f.now)
	if err != nil || id == uuid.Nil {
		t.Fatalf("confirm: %v", err)
	}
	f.insertRequests(t, f.response("production", 401, `{"message":"invalid token"}`, f.minutesAgo(1)))
	f.now = f.now.Add(10 * time.Minute)
	f.run(t)
	var confirmed responseIssue
	for _, r := range f.responseIssues(t) {
		if r.ID == id {
			confirmed = r
		}
	}
	if serverCaused(confirmed) != "confirmed" || confirmed.Status != 401 || confirmed.IssueStatus != "unresolved" {
		t.Fatalf("confirmed = %+v", confirmed)
	}

	if _, err := issues.MarkServerCaused(f.ctx, f.pool, f.conn, f.seed.ProjectID, f.seed.AppID, "0000000000000000", issues.Confirmed, user, f.now); err != issues.ErrUnknownFingerprint {
		t.Errorf("unknown fingerprint: %v", err)
	}
}

// TestConfirmingKeepsTheHistoryUpkeepSkipped: a client error nobody had marked
// is skipped by upkeep; confirming it backfills its earlier occurrences into
// the new Issue's counts and first seen, and upkeep then adds only new ones.
func TestConfirmingKeepsTheHistoryUpkeepSkipped(t *testing.T) {
	f := newFixture(t)
	body := `{"message":"invalid token"}`
	f.insertRequests(t,
		f.response("production", 401, body, f.minutesAgo(30)),
		f.response("production", 401, body, f.minutesAgo(20)),
		f.response("staging", 401, body, f.minutesAgo(10)))
	f.run(t)
	if got := f.responseIssues(t); len(got) != 0 {
		t.Fatalf("issues = %+v, want none for an ordinary 401", got)
	}
	user := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'rev@example.com')`, user); err != nil {
		t.Fatal(err)
	}

	id, err := issues.MarkServerCaused(f.ctx, f.pool, f.conn, f.seed.ProjectID, f.seed.AppID, fingerprint.Response(401, body), issues.Confirmed, user, f.now)
	if err != nil {
		t.Fatal(err)
	}
	counts := f.envCounts(t, id)
	if counts["production"] != 2 || counts["staging"] != 1 {
		t.Fatalf("counts after confirming = %v, want production 2 and staging 1", counts)
	}
	var first time.Time
	if err := f.pool.QueryRow(f.ctx, `SELECT first_seen FROM issues WHERE id = $1`, id).Scan(&first); err != nil {
		t.Fatal(err)
	}
	if want := f.minutesAgo(30).Truncate(time.Minute); !first.Equal(want) {
		t.Errorf("first seen = %v, want %v, the earliest occurrence", first, want)
	}

	f.now = f.now.Add(10 * time.Minute)
	f.insertRequests(t, f.response("production", 401, body, f.now.Add(-5*time.Minute)))
	f.run(t)
	if counts := f.envCounts(t, id); counts["production"] != 3 || counts["staging"] != 1 {
		t.Errorf("counts after another occurrence = %v, want production 3 and staging 1, none counted twice", counts)
	}
}

func TestBackfillStampsOldErrorResponsesLikeIngest(t *testing.T) {
	f := newFixture(t)
	bodies := map[int][]string{
		500: {`{"message":"User 123 not found"}`, `{"error":{"message":"db 5f3a9c01b7 down"}}`, `{"error":"plain \"q\" x@y.io"}`, `{"detail":"d1"}`,
			`{"title":"t"}`, `{"errors":[{"message":"e"}]}`, "Bad gateway\nsecond", "", `{"foo":1}`, `["a"]`, "é" + fmt.Sprint(time.Now().Year())},
		404: {`{"message":"gone 'abc def' 77"}`},
	}
	var rows []pipeline.RequestRow
	want := map[string]bool{}
	for status, list := range bodies {
		for _, b := range list {
			r := f.response("production", status, b, f.minutesAgo(10))
			want[r.Fingerprint] = true
			r.Fingerprint, r.FingerprintVersion = "", 0 // stored before Fingerprints existed
			rows = append(rows, r)
		}
	}
	rows = append(rows, f.response("production", 200, "fine", f.minutesAgo(10)))
	rows[len(rows)-1].Fingerprint, rows[len(rows)-1].FingerprintVersion = "", 0
	f.insertRequests(t, rows...)

	if err := f.upkeep.Backfill(f.ctx); err != nil {
		t.Fatal(err)
	}
	cur, err := f.conn.Query(f.ctx, `SELECT fingerprint, fingerprint_version, status_code FROM api_requests`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cur.Close() }()
	stamped := 0
	for cur.Next() {
		var fp string
		var v uint8
		var status uint16
		if err := cur.Scan(&fp, &v, &status); err != nil {
			t.Fatal(err)
		}
		if status == 200 {
			if fp != "" || v != 0 {
				t.Errorf("a 200 response was stamped: %q v%d", fp, v)
			}
			continue
		}
		stamped++
		if v != fingerprint.Version || !want[fp] {
			t.Errorf("backfilled %q v%d is not the fingerprint ingest computes", fp, v)
		}
	}
	if stamped != len(rows)-1 {
		t.Errorf("stamped %d error responses, want %d", stamped, len(rows)-1)
	}
	var rolled uint64
	if err := f.conn.QueryRow(f.ctx, `SELECT sum(occurrences) FROM api_errors_1m WHERE source = 'response'`).Scan(&rolled); err != nil || rolled != uint64(len(rows)-1) {
		t.Errorf("rollup holds %d, %v; want %d", rolled, err, len(rows)-1)
	}
}

func TestAResponseIssueRemembersItsFirstSeenRelease(t *testing.T) {
	f := newFixture(t)
	r := f.response("production", 500, `{"message":"boom"}`, f.minutesAgo(10))
	r.Release = "v4"
	f.insertRequests(t, r)
	f.run(t)
	var first, regressed *string
	if err := f.pool.QueryRow(f.ctx, `SELECT first_seen_release, regressed_in_release FROM issues`).Scan(&first, &regressed); err != nil {
		t.Fatal(err)
	}
	if first == nil || *first != "v4" || regressed != nil {
		t.Fatalf("first %v, regressed %v, want v4 and none", first, regressed)
	}
}
