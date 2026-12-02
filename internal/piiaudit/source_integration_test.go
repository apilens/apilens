//go:build integration

package piiaudit

import (
	"context"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

func TestScanClickHouse(t *testing.T) {
	ctx := context.Background()
	cfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, cfg, testutil.Logger(t)); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	project, other := uuid.New(), uuid.New()
	now := time.Now().UTC()
	batch, err := conn.PrepareBatch(ctx, `INSERT INTO api_requests
		(project_id, app_id, timestamp, method, path, raw_path, request_headers, response_headers, request_payload, response_payload)`)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range []struct {
		project uuid.UUID
		at      time.Time
		path    string
		rawPath string
		reqBody string
	}{
		{project, now.Add(-time.Minute), "/users", "/users?email=jane%40example.com", `{"card":"4111111111111111"}`},
		{project, now.Add(-2 * time.Minute), "/users", "/users", `{"card":"[redacted]"}`},
		{project, now.Add(-3 * time.Hour), "/old", "/old", `{"email":"old@example.com"}`},   // outside -since
		{other, now.Add(-time.Minute), "/other", "/other", `{"email":"other@example.com"}`}, // other project
	} {
		if err := batch.Append(r.project, uuid.Nil, r.at, "POST", r.path, r.rawPath, "{}", "{}", r.reqBody, ""); err != nil {
			t.Fatal(err)
		}
	}
	if err := batch.Send(); err != nil {
		t.Fatal(err)
	}

	s := NewScanner(DefaultDetectors())
	if err := ScanClickHouse(ctx, conn, Sample{ProjectID: project, Since: time.Hour, Limit: 100}, s); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, f := range s.Findings() {
		got = append(got, f.Endpoint+"|"+f.Field+"|"+f.Pattern)
	}
	slices.Sort(got)
	if want := []string{"POST /users|raw_path|email", "POST /users|request_payload|card"}; !slices.Equal(got, want) {
		t.Fatalf("findings = %q, want %q", got, want)
	}
	if s.Records() != 2 {
		t.Fatalf("records = %d, want 2", s.Records())
	}

	s = NewScanner(DefaultDetectors())
	if err := ScanClickHouse(ctx, conn, Sample{ProjectID: project, Since: time.Hour, Limit: 1}, s); err != nil {
		t.Fatal(err)
	}
	if s.Records() != 1 {
		t.Fatalf("limited records = %d, want 1", s.Records())
	}
}

// TestScanLlmContent scans the stored prompts and replies of LLM calls: by
// the endpoint that made the call, each shared message once, only this
// project's and only within -since.
func TestScanLlmContent(t *testing.T) {
	ctx := context.Background()
	cfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, cfg, testutil.Logger(t)); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	project, other := uuid.New(), uuid.New()
	now := time.Now().UTC()
	blobs, err := conn.PrepareBatch(ctx, `INSERT INTO api_llm_content_blobs (project_id, hash, timestamp, message)`)
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range []struct {
		project       uuid.UUID
		hash, message string
	}{
		{project, "sys", `{"role":"system","text":"Escalate to ops@acme.io"}`},
		{project, "user", `{"role":"user","text":"card 4111111111111111"}`},
		{project, "ask", `{"role":"assistant","text":"","tool_calls":[{"name":"lookup","arguments":"{\"email\":\"jane@example.com\"}"}]}`},
		{project, "clean", `{"role":"assistant","text":"Done."}`},
		{other, "sys", `{"role":"system","text":"other@example.com"}`},
	} {
		if err := blobs.Append(b.project, b.hash, now, b.message); err != nil {
			t.Fatal(err)
		}
	}
	if err := blobs.Send(); err != nil {
		t.Fatal(err)
	}
	calls, err := conn.PrepareBatch(ctx, `INSERT INTO api_llm_content (project_id, app_id, timestamp, method, path, message_hashes, reply_hash)`)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		project uuid.UUID
		at      time.Time
		path    string
		hashes  []string
		reply   string
	}{
		{project, now.Add(-time.Minute), "/chat", []string{"sys", "user"}, "ask"},
		{project, now.Add(-2 * time.Minute), "", []string{"sys"}, "clean"}, // the system prompt again: scanned once
		{project, now.Add(-3 * time.Hour), "/old", []string{"user"}, ""},   // outside -since
		{other, now.Add(-time.Minute), "/other", []string{"sys"}, ""},      // other project
	} {
		if err := calls.Append(c.project, uuid.Nil, c.at, "POST", c.path, c.hashes, c.reply); err != nil {
			t.Fatal(err)
		}
	}
	if err := calls.Send(); err != nil {
		t.Fatal(err)
	}

	s := NewScanner(DefaultDetectors())
	if err := ScanLlmContent(ctx, conn, Sample{ProjectID: project, Since: time.Hour, Limit: 100}, s); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, f := range s.Findings() {
		got = append(got, f.Endpoint+"|"+f.Field+"|"+f.Pattern+"|"+strconv.Itoa(f.Count))
	}
	slices.Sort(got)
	want := []string{
		"POST /chat|llm_content.system|email|1",
		"POST /chat|llm_content.tool_arguments|email|1",
		"POST /chat|llm_content.user|card|1",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("findings = %q, want %q", got, want)
	}
	if s.Records() != 2 {
		t.Fatalf("records = %d, want 2", s.Records())
	}
}
