//go:build integration

package query_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/testutil"
)

// contentAuthorizer lets every user view the project and only admin read AI
// content (ai.content.read); for broken the content check cannot be answered.
type contentAuthorizer struct {
	project       uuid.UUID
	admin, broken uuid.UUID
}

func (a contentAuthorizer) AuthorizeProject(_ context.Context, p authn.Principal, _ string, perm authz.Permission) (authz.Target, error) {
	if perm == authz.ProjectReadAIContent && p.UserID == a.broken {
		return authz.Target{}, authz.ErrUnavailable
	}
	if perm == authz.ProjectReadAIContent && p.UserID != a.admin {
		return authz.Target{}, authz.ErrForbidden
	}
	return authz.Target{ProjectID: a.project}, nil
}

type contentEnv struct {
	ctx                   context.Context
	pool                  *pgxpool.Pool
	conn                  driver.Conn
	mine                  bootstrap.Result
	admin, viewer, broken uuid.UUID
	get                   func(user uuid.UUID, path string, out any) int
}

type contentMsg struct {
	Role       string `json:"role"`
	Text       string `json:"text"`
	ToolCallID string `json:"tool_call_id"`
	ToolCalls  []struct {
		ID, Name, Arguments string
	} `json:"tool_calls"`
	Truncated bool `json:"truncated"`
}

type contentOut struct {
	State     string       `json:"state"`
	Messages  []contentMsg `json:"messages"`
	Reply     *contentMsg  `json:"reply"`
	Truncated bool         `json:"truncated"`
	Expired   int          `json:"expired"`
}

// TestAIContent checks the content of GET /api/v1/ai/calls/{id} and of a
// session thread (P8.4, P8.6): the transcript for ai.content.read, "hidden"
// for a viewer and a read key, "none" when nothing was captured, expired
// messages counted, never another project's content.
// newContentEnv serves the query API to a read key and to signed-in users
// named by a test header.
func newContentEnv(t *testing.T) contentEnv {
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
	mine, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	admin, viewer, broken := uuid.New(), uuid.New(), uuid.New()

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	api := srv.API()
	// A signed-in user named by a test header, as authn.Middleware would set it.
	api.UseMiddleware(func(hc huma.Context, next func(huma.Context)) {
		if id, err := uuid.Parse(hc.Header("X-Test-User")); err == nil {
			hc = huma.WithContext(hc, authn.WithPrincipal(hc.Context(), authn.Principal{Kind: authn.KindUser, UserID: id}))
		}
		next(hc)
	})
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	api.UseMiddleware(query.AuthMiddleware(api, verifier, contentAuthorizer{project: mine.ProjectID, admin: admin, broken: broken}))
	query.Register(api, query.NewService(conn, q), nil)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	get := func(user uuid.UUID, path string, out any) int {
		t.Helper()
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		if user == uuid.Nil {
			req.Header.Set("Authorization", "Bearer "+mine.ReadKey)
		} else {
			req.Header.Set("X-Test-User", user.String())
			u, _ := url.Parse(req.URL.String())
			qs := u.Query()
			qs.Set("project", "shop")
			u.RawQuery = qs.Encode()
			req.URL = u
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if out != nil && resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode
	}
	return contentEnv{ctx: ctx, pool: pool, conn: conn, mine: mine, admin: admin, viewer: viewer, broken: broken, get: get}
}

func TestAIContent(t *testing.T) {
	env := newContentEnv(t)
	ctx, conn, mine, admin, viewer, get := env.ctx, env.conn, env.mine, env.admin, env.viewer, env.get
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-5 * time.Minute).Truncate(time.Second).Add(321 * time.Millisecond)
	call := func(i int, conv string) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Second),
			TraceID: "trace-" + string(rune('a'+i)), SpanID: "span-" + string(rune('a'+i)), ResponseID: "msg_" + string(rune('a'+i)),
			Attribution: "request", Method: "POST", Path: "/chat", Provider: "openai", RequestModel: "gpt-4o", Operation: "chat",
			Status: "ok", Attempt: 1, DurationMs: 300, ConversationID: conv}
	}
	calls := []pipeline.LlmCallRow{call(0, "conv-1"), call(1, "conv-1"), call(2, "")}
	if err := ins.LlmCalls(ctx, calls); err != nil {
		t.Fatal(err)
	}
	blob := func(m string) pipeline.LlmContentBlob {
		sum := sha256.Sum256([]byte(m))
		return pipeline.LlmContentBlob{Hash: hex.EncodeToString(sum[:]), Message: m}
	}
	system := blob(`{"role":"system","text":"Be brief."}`)
	user1 := blob(`{"role":"user","text":"Where is order 7?"}`)
	ask := blob(`{"role":"assistant","text":"","tool_calls":[{"id":"call_1","name":"lookup","arguments":"{\"order\":7}"}]}`)
	result := blob(`{"role":"tool","text":"shipped","tool_call_id":"call_1"}`)
	reply := blob(`{"role":"assistant","text":"It shipped.…[truncated]","truncated":true}`)
	content := func(c pipeline.LlmCallRow, hashes []string, reply string, blobs ...pipeline.LlmContentBlob) pipeline.LlmContentRow {
		roles := make([]string, len(hashes))
		for i := range roles {
			roles[i] = "user"
		}
		return pipeline.LlmContentRow{ProjectID: c.ProjectID, AppID: c.AppID, Environment: c.Environment, Timestamp: c.Timestamp, Attempt: c.Attempt,
			TraceID: c.TraceID, SpanID: c.SpanID, RequestModel: c.RequestModel, ResponseID: c.ResponseID, ConversationID: c.ConversationID,
			Method: c.Method, Path: c.Path, Roles: roles, Hashes: hashes, ReplyHash: reply, Truncated: reply != "", Blobs: blobs}
	}
	if err := ins.LlmContent(ctx, []pipeline.LlmContentRow{
		content(calls[0], []string{system.Hash, user1.Hash}, ask.Hash, system, user1, ask),
		// The second turn repeats the system prompt (one blob) and names a message no longer kept.
		content(calls[1], []string{system.Hash, user1.Hash, ask.Hash, result.Hash, "h-gone"}, reply.Hash, system, result, reply),
	}); err != nil {
		t.Fatal(err)
	}

	var list struct {
		Calls []struct {
			ID         string `json:"id"`
			ResponseID string `json:"response_id"`
		} `json:"calls"`
	}
	if code := get(uuid.Nil, "/api/v1/ai/calls?range=1h", &list); code != http.StatusOK || len(list.Calls) != 3 {
		t.Fatalf("calls = %d %+v", code, list)
	}
	ids := map[string]string{}
	for _, c := range list.Calls {
		ids[c.ResponseID] = c.ID
	}
	detail := func(user uuid.UUID, responseID string) contentOut {
		t.Helper()
		var d struct {
			Content contentOut `json:"content"`
		}
		if code := get(user, "/api/v1/ai/calls/"+url.PathEscape(ids[responseID]), &d); code != http.StatusOK {
			t.Fatalf("detail %s = %d", responseID, code)
		}
		return d.Content
	}

	c := detail(admin, "msg_b")
	if c.State != "captured" || len(c.Messages) != 4 || c.Expired != 1 || c.Reply == nil || !c.Reply.Truncated || !c.Truncated {
		t.Fatalf("admin content = %+v", c)
	}
	if m := c.Messages[2]; m.Role != "assistant" || len(m.ToolCalls) != 1 || m.ToolCalls[0].Name != "lookup" || m.ToolCalls[0].Arguments != `{"order":7}` {
		t.Errorf("tool call = %+v", m)
	}
	if m := c.Messages[3]; m.Role != "tool" || m.ToolCallID != "call_1" || m.Text != "shipped" {
		t.Errorf("tool result = %+v", m)
	}
	if got := detail(admin, "msg_c"); got.State != "none" || len(got.Messages) != 0 || got.Reply != nil {
		t.Errorf("no content = %+v", got)
	}
	// Without ai.content.read: hidden, nothing of it read or sent; a read key never reads it.
	for name, u := range map[string]uuid.UUID{"viewer": viewer, "read key": uuid.Nil} {
		for _, id := range []string{"msg_b", "msg_c"} {
			if got := detail(u, id); got.State != "hidden" || len(got.Messages) != 0 || got.Reply != nil {
				t.Errorf("%s content of %s = %+v", name, id, got)
			}
		}
	}
	// Storing switched off (the project's switch, or its org's): nothing is shown, whatever is
	// still stored (content written after the purge, before the edges saw the switch).
	for _, sql := range []string{
		`UPDATE projects SET store_llm_content = false WHERE id = $1`,
		`UPDATE organizations SET store_llm_content = false WHERE id = (SELECT org_id FROM projects WHERE id = $1)`,
	} {
		if _, err := env.pool.Exec(ctx, sql, mine.ProjectID); err != nil {
			t.Fatal(err)
		}
		if got := detail(admin, "msg_b"); got.State != "off" || len(got.Messages) != 0 || got.Reply != nil {
			t.Errorf("storing off (%s): content = %+v", sql[:30], got)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE projects SET store_llm_content = true WHERE id = $1; `, mine.ProjectID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE organizations SET store_llm_content = true WHERE id = (SELECT org_id FROM projects WHERE id = $1)`, mine.ProjectID); err != nil {
			t.Fatal(err)
		}
	}
	// A permission check that cannot be answered costs the content, not the call.
	if got := detail(env.broken, "msg_b"); got.State != "unavailable" || len(got.Messages) != 0 {
		t.Errorf("authz down: content = %+v", got)
	}

	// The conversation's thread: each step's content, each turn linked by its request id field.
	session := func(user uuid.UUID) []contentOut {
		t.Helper()
		var s struct {
			Turns []struct {
				Steps []struct {
					Content contentOut `json:"content"`
				} `json:"steps"`
			} `json:"turns"`
		}
		if code := get(user, "/api/v1/ai/sessions/"+url.PathEscape("c:conv-1"), &s); code != http.StatusOK {
			t.Fatalf("session = %d", code)
		}
		var out []contentOut
		for _, turn := range s.Turns {
			for _, st := range turn.Steps {
				out = append(out, st.Content)
			}
		}
		return out
	}
	steps := session(admin)
	if len(steps) != 2 || steps[0].State != "captured" || len(steps[0].Messages) != 2 || steps[0].Reply == nil ||
		len(steps[0].Reply.ToolCalls) != 1 || steps[1].State != "captured" || len(steps[1].Messages) != 4 || steps[1].Expired != 1 {
		t.Fatalf("admin thread = %+v", steps)
	}
	for _, st := range session(viewer) {
		if st.State != "hidden" || len(st.Messages) != 0 {
			t.Errorf("viewer thread step = %+v", st)
		}
	}
	for _, st := range session(env.broken) {
		if st.State != "unavailable" {
			t.Errorf("authz down: thread step = %+v", st)
		}
	}
}

// A session whose calls name thousands of distinct messages still opens: the
// hash lists are read in chunks, and only the steps inside the thread's 4 MB
// content budget are read.
func TestAIContentLargeSession(t *testing.T) {
	env := newContentEnv(t)
	ctx, mine := env.ctx, env.mine
	ins := pipeline.ClickHouseInserters(env.conn)
	at := time.Now().UTC().Add(-5 * time.Minute).Truncate(time.Second)
	const perCall = 2100
	var calls []pipeline.LlmCallRow
	var contents []pipeline.LlmContentRow
	for i := range 2 {
		c := pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Second),
			TraceID: fmt.Sprintf("trace-big-%d", i), SpanID: fmt.Sprintf("span-big-%d", i), ResponseID: fmt.Sprintf("big_%d", i),
			Attribution: "request", Method: "POST", Path: "/chat", Provider: "openai", RequestModel: "gpt-4o", Operation: "chat",
			Status: "ok", Attempt: 1, DurationMs: 300, ConversationID: "conv-big"}
		calls = append(calls, c)
		row := pipeline.LlmContentRow{ProjectID: c.ProjectID, AppID: c.AppID, Environment: c.Environment, Timestamp: c.Timestamp, Attempt: 1,
			TraceID: c.TraceID, SpanID: c.SpanID, RequestModel: c.RequestModel, ResponseID: c.ResponseID, ConversationID: c.ConversationID,
			Method: c.Method, Path: c.Path}
		for j := range perCall {
			m := fmt.Sprintf(`{"role":"user","text":"message %d of call %d"}`, j, i)
			sum := sha256.Sum256([]byte(m))
			h := hex.EncodeToString(sum[:])
			row.Roles, row.Hashes = append(row.Roles, "user"), append(row.Hashes, h)
			row.Blobs = append(row.Blobs, pipeline.LlmContentBlob{Hash: h, Message: m, At: c.Timestamp})
		}
		contents = append(contents, row)
	}
	if err := ins.LlmCalls(ctx, calls); err != nil {
		t.Fatal(err)
	}
	if err := ins.LlmContent(ctx, contents); err != nil {
		t.Fatal(err)
	}
	var s struct {
		Turns []struct {
			Steps []struct {
				Content contentOut `json:"content"`
			} `json:"steps"`
		} `json:"turns"`
	}
	if code := env.get(env.admin, "/api/v1/ai/sessions/"+url.PathEscape("c:conv-big"), &s); code != http.StatusOK {
		t.Fatalf("session = %d", code)
	}
	n := 0
	for _, turn := range s.Turns {
		for _, st := range turn.Steps {
			if st.Content.State != "captured" || len(st.Content.Messages) != perCall {
				t.Errorf("step: state %s, %d messages", st.Content.State, len(st.Content.Messages))
			}
			n++
		}
	}
	if n != 2 {
		t.Fatalf("steps = %d", n)
	}
}
