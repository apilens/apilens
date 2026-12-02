//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestAISessions checks GET /api/v1/ai/sessions (conversations and agent runs,
// not one-off calls; the agent and tool filters) and /api/v1/ai/sessions/{key}
// (turns of steps, grouped tools, the tools' spans, the request, a loop flag),
// never another project's.
func TestAISessions(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	now := time.Now().UTC()
	at := now.Add(-20 * time.Minute).Truncate(time.Second).Add(250 * time.Millisecond)
	n := 0
	call := func(trace, conv string, offset time.Duration, tools ...string) pipeline.LlmCallRow {
		n++
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(offset),
			TraceID: trace, SpanID: "sp" + string(rune('a'+n)), ResponseID: "msg_" + string(rune('a'+n)), Attribution: "request",
			Method: "POST", Path: "/chat", ConsumerID: "acme", ConsumerName: "Acme", Provider: "anthropic", RequestModel: "claude-sonnet-4-5",
			Operation: "chat", InputTokens: 1000, OutputTokens: 100, Status: "ok", Attempt: 1, DurationMs: 400,
			ConversationID: conv, AgentName: "support-bot", ToolCalls: tools}
	}
	other := call("tr-other", "chat-1", 0, "search")
	other.ProjectID, other.AppID = theirs.ProjectID, theirs.AppID
	rows := []pipeline.LlmCallRow{
		// A conversation of two turns; the first loops on search_docs.
		call("tr1", "chat-1", 0, "search_docs"), call("tr1", "chat-1", 2*time.Second, "search_docs"),
		call("tr1", "chat-1", 4*time.Second, "search_docs"), call("tr1", "chat-1", 6*time.Second),
		call("tr2", "chat-1", 10*time.Minute),
		// An agent run with no conversation id.
		call("tr3", "", 11*time.Minute, "get_order"), call("tr3", "", 11*time.Minute+3*time.Second),
		// A one-off call: no session.
		call("tr4", "", 12*time.Minute),
		other,
	}
	// A copy of the run's first call stored twice (two ingest replicas), and chat-1 reused in staging.
	staging := call("tr9", "chat-1", time.Minute)
	staging.Environment = "staging"
	if err := ins.LlmCalls(ctx, append(rows, rows[5], staging)); err != nil {
		t.Fatal(err)
	}
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(600 * time.Millisecond), TraceID: "tr1", SpanID: "tool1", Name: "GET docs.internal/search", Kind: "client", DurationMs: 300, Status: "ok"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(-100 * time.Millisecond), Method: "POST", Path: "/chat", RawPath: "/chat",
			StatusCode: 200, TraceID: "tr1", SpanID: "req1", ResponseTimeMs: 7000, Sampled: true},
	}); err != nil {
		t.Fatal(err)
	}

	type row struct {
		Key       string   `json:"key"`
		Kind      string   `json:"kind"`
		Turns     uint64   `json:"turns"`
		Calls     uint64   `json:"calls"`
		ToolCalls uint64   `json:"tool_calls"`
		Tools     []string `json:"tools"`
		Agent     string   `json:"agent"`
		CostNUSD  uint64   `json:"cost_nusd"`
	}
	type list struct {
		Total    uint64 `json:"total"`
		Sessions []row  `json:"sessions"`
	}
	sessions := func(q string) list {
		t.Helper()
		var l list
		if code := get(mine.ReadKey, "/api/v1/ai/sessions?range=1h&"+q, &l); code != http.StatusOK {
			t.Fatalf("%s: status %d", q, code)
		}
		return l
	}
	l := sessions("env=production")
	if l.Total != 2 || len(l.Sessions) != 2 {
		t.Fatalf("sessions: %+v", l)
	}
	run, conv := l.Sessions[0], l.Sessions[1] // latest activity first
	if run.Key != "t:tr3" || run.Kind != "run" || run.Calls != 2 || run.Turns != 1 {
		t.Fatalf("run: %+v", run)
	}
	if conv.Key != "c:chat-1" || conv.Kind != "conversation" || conv.Turns != 2 || conv.Calls != 5 || conv.ToolCalls != 3 ||
		len(conv.Tools) != 1 || conv.Agent != "support-bot" || conv.CostNUSD == 0 {
		t.Fatalf("conversation: %+v", conv)
	}
	// The run's call stored twice is counted and charged once: 2 calls, at the price of 2.
	if run.CostNUSD != 2*(1000*3000+100*15000) {
		t.Fatalf("run spend counts a duplicate: %+v", run)
	}
	if l := sessions("tool=get_order"); l.Total != 1 || l.Sessions[0].Key != "t:tr3" {
		t.Fatalf("tool filter: %+v", l)
	}
	if l := sessions("agent=nobody"); l.Total != 0 {
		t.Fatalf("agent filter: %+v", l)
	}

	var d struct {
		Session row `json:"session"`
		Turns   []struct {
			TraceID   string `json:"trace_id"`
			RequestID string `json:"request_id"`
			Loop      bool   `json:"loop"`
			Steps     []struct {
				Tools []struct {
					Name  string `json:"name"`
					Calls uint64 `json:"calls"`
				} `json:"tools"`
				Work struct {
					Spans int      `json:"spans"`
					Names []string `json:"names"`
				} `json:"work"`
			} `json:"steps"`
		} `json:"turns"`
		ToolUse []struct {
			Name  string `json:"name"`
			Calls uint64 `json:"calls"`
		} `json:"tool_use"`
	}
	if code := get(mine.ReadKey, "/api/v1/ai/sessions/"+url.PathEscape("c:chat-1")+"?env=production", &d); code != http.StatusOK {
		t.Fatalf("detail: %d", code)
	}
	if d.Session.Turns != 2 || len(d.Turns) != 2 || d.Turns[0].TraceID != "tr1" || !d.Turns[0].Loop || d.Turns[1].Loop {
		t.Fatalf("turns: %+v", d.Turns)
	}
	if d.Turns[0].RequestID == "" || len(d.Turns[0].Steps) != 4 || d.Turns[0].Steps[0].Work.Spans != 1 || d.Turns[0].Steps[0].Work.Names[0] != "GET docs.internal/search" {
		t.Fatalf("first turn: %+v", d.Turns[0])
	}
	if len(d.ToolUse) != 1 || d.ToolUse[0].Calls != 3 {
		t.Fatalf("tool use: %+v", d.ToolUse)
	}
	// Without an environment, the id reused in staging joins the thread; with one, it does not (checked above).
	if code := get(mine.ReadKey, "/api/v1/ai/sessions/"+url.PathEscape("c:chat-1"), &d); code != http.StatusOK || d.Session.Turns != 3 {
		t.Fatalf("all environments: %d %+v", code, d.Session)
	}
	// Another project cannot read it; an unknown key is not found.
	if code := get(theirs.ReadKey, "/api/v1/ai/sessions/"+url.PathEscape("c:chat-1"), &d); code != http.StatusOK || d.Session.Calls != 1 {
		t.Fatalf("theirs sees only its own chat-1: %d %+v", code, d.Session)
	}
	for _, key := range []string{"c:nope", "x:bad", "t:"} {
		if code := get(mine.ReadKey, "/api/v1/ai/sessions/"+url.PathEscape(key), &d); code != http.StatusNotFound {
			t.Fatalf("%s: %d", key, code)
		}
	}
}
