//go:build integration

package query_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestAIToolsAgents checks GET /api/v1/ai/tools-agents (P7.7): agents from
// their spans and model calls (runs, failures, tool runs, spend), an agent
// known only from its calls (runs = traces), tools with failures and
// percentiles from their spans, never another project's, a call stored
// twice counted once.
func TestAIToolsAgents(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)
	n := 0
	span := func(trace, kind, agent, tool string, ms float64, failed bool) pipeline.SpanRow {
		n++
		st := "ok"
		if failed {
			st = "error"
		}
		attrs := map[string]string{"apilens.ai.kind": kind}
		if agent != "" {
			attrs["apilens.ai.agent"] = agent
		}
		if tool != "" {
			attrs["apilens.ai.tool"] = tool
		}
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: trace, SpanID: string(rune('a'+n)) + "000000000000000", Name: kind, Kind: "internal", DurationMs: ms,
			Status: st, Attributes: attrs}
	}
	theirSpan := span("tx", "tool", "planner", "search", 5, false)
	theirSpan.ProjectID, theirSpan.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		span("t1", "agent", "planner", "", 3000, false), span("t2", "agent", "planner", "", 2000, true),
		span("t1", "tool", "planner", "search", 100, false), span("t1", "tool", "planner", "search", 300, true),
		span("t2", "tool", "planner", "search", 200, false), span("t2", "tool", "", "calculator", 10, false),
		span("t1", "generation", "planner", "", 900, false), // not a tool, not an agent run
		theirSpan,
	}); err != nil {
		t.Fatal(err)
	}
	call := func(trace, agent, resp string, failed bool) pipeline.LlmCallRow {
		r := pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: trace, SpanID: "c" + resp, ResponseID: resp, Attribution: "request", Method: "POST", Path: "/chat",
			Provider: "openai", RequestModel: "gpt-4o", ResponseModel: "gpt-4o-2024-08-06", Operation: "chat",
			InputTokens: 1000, OutputTokens: 100, Status: "ok", Attempt: 1, AgentName: agent, CaptureLayer: "otel"}
		if failed {
			r.Status, r.ErrorType = "error", "rate_limit"
		}
		return r
	}
	dup := call("t1", "planner", "r1", false)
	dup.ToolCalls = []string{"search"} // the model asked for search: its sessions exist
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{
		dup, dup, call("t2", "planner", "r2", true), call("t3", "writer", "r3", false), call("t4", "writer", "r4", false),
		call("t4", "", "r5", false),
	}); err != nil {
		t.Fatal(err)
	}

	type agentRow struct {
		Name        string `json:"name"`
		Runs        uint64 `json:"runs"`
		FailedRuns  uint64 `json:"failed_runs"`
		ToolCalls   uint64 `json:"tool_calls"`
		FailedCalls uint64 `json:"failed_calls"`
		Calls       uint64 `json:"calls"`
		CostNUSD    uint64 `json:"cost_nusd"`
		InputTokens uint64 `json:"input_tokens"`
	}
	type toolRow struct {
		Name     string   `json:"name"`
		Calls    uint64   `json:"calls"`
		Failures uint64   `json:"failures"`
		P50Ms    *float64 `json:"p50_ms"`
		P95Ms    *float64 `json:"p95_ms"`
		Agents   []string `json:"agents"`
		Asked    uint64   `json:"asked_calls"`
	}
	var out struct {
		Agents []agentRow `json:"agents"`
		Tools  []toolRow  `json:"tools"`
	}
	if code := get(mine.ReadKey, "/api/v1/ai/tools-agents?range=1h", &out); code != http.StatusOK {
		t.Fatalf("code = %d", code)
	}
	if len(out.Agents) != 2 {
		t.Fatalf("agents = %+v", out.Agents)
	}
	p, w := out.Agents[0], out.Agents[1]
	if p.Name != "planner" || p.Runs != 2 || p.FailedRuns != 1 || p.ToolCalls != 3 || p.Calls != 2 || p.FailedCalls != 1 ||
		p.InputTokens != 2000 || p.CostNUSD == 0 {
		t.Errorf("planner = %+v", p)
	}
	if w.Name != "writer" || w.Runs != 2 || w.FailedRuns != 0 || w.ToolCalls != 0 || w.Calls != 2 {
		t.Errorf("writer = %+v (runs are its traces: it sent no agent span)", w)
	}
	if len(out.Tools) != 2 {
		t.Fatalf("tools = %+v", out.Tools)
	}
	s, c := out.Tools[0], out.Tools[1]
	if s.Name != "search" || s.Calls != 3 || s.Failures != 1 || s.P50Ms == nil || *s.P50Ms != 200 || s.P95Ms == nil ||
		*s.P95Ms < 200 || len(s.Agents) != 1 || s.Agents[0] != "planner" || s.Asked != 1 {
		t.Errorf("search = %+v", s)
	}
	if c.Name != "calculator" || c.Calls != 1 || len(c.Agents) != 0 || c.Asked != 0 {
		t.Errorf("calculator = %+v", c)
	}
	// A framework call still being linked shows on the overview, once per span.
	held := pipeline.LlmPendingRow{LlmCallRow: call("t9", "planner", "r9", false), ParentSpanID: "p1", ReceivedAt: at}
	moved := pipeline.LlmPendingRow{LlmCallRow: call("t8", "planner", "r8", false), ParentSpanID: "p1", ReceivedAt: at}
	// An exporter's retry of the same span, received the next day: one call.
	retry := held
	retry.ReceivedAt = at.Add(25 * time.Hour)
	if err := ins.LlmPending(ctx, []pipeline.LlmPendingRow{held, retry, moved}); err != nil {
		t.Fatal(err)
	}
	// The reconcile job marks a moved call with a newer version: it no longer counts.
	if err := conn.Exec(ctx, `INSERT INTO api_llm_calls_pending (project_id, app_id, environment, timestamp, trace_id, span_id,
		received_at, moved, version) VALUES (?, ?, 'production', ?, 't8', 'cr8', ?, 1, 1)`, mine.ProjectID, mine.AppID, at, at); err != nil {
		t.Fatal(err)
	}
	var ov struct {
		Pending uint64 `json:"pending"`
	}
	if code := get(mine.ReadKey, "/api/v1/ai/overview?range=1h", &ov); code != http.StatusOK || ov.Pending != 1 {
		t.Fatalf("overview = %d, pending %d, want 1", code, ov.Pending)
	}
	if code := get(theirs.ReadKey, "/api/v1/ai/overview?range=1h", &ov); code != http.StatusOK || ov.Pending != 0 {
		t.Fatalf("their overview = %d, pending %d, want 0", code, ov.Pending)
	}
	var theirsOut struct {
		Agents []agentRow `json:"agents"`
		Tools  []toolRow  `json:"tools"`
	}
	if code := get(theirs.ReadKey, "/api/v1/ai/tools-agents?range=1h", &theirsOut); code != http.StatusOK ||
		len(theirsOut.Tools) != 1 || theirsOut.Tools[0].Calls != 1 || len(theirsOut.Agents) != 1 || theirsOut.Agents[0].ToolCalls != 1 {
		t.Fatalf("theirs = %d %+v", code, theirsOut)
	}

	// Tool spans stored at a sampling weight stand for that many runs
	// (ADR 0018): one kept at a rate of 0.25 and one failed run, always kept.
	fetch := func(ms float64, failed bool, weight float64) pipeline.SpanRow {
		s := span("ty", "tool", "", "fetch", ms, failed)
		s.ProjectID, s.AppID, s.SamplingWeight = theirs.ProjectID, theirs.AppID, weight
		return s
	}
	if err := ins.Spans(ctx, []pipeline.SpanRow{fetch(50, false, 4), fetch(900, true, 1)}); err != nil {
		t.Fatal(err)
	}
	if code := get(theirs.ReadKey, "/api/v1/ai/tools-agents?range=1h", &theirsOut); code != http.StatusOK || len(theirsOut.Tools) != 2 {
		t.Fatalf("theirs with weighted spans = %d %+v", code, theirsOut)
	}
	// 5 runs, 1 failure; four of the five took 50 ms, so that is the median.
	if f := theirsOut.Tools[0]; f.Name != "fetch" || f.Calls != 5 || f.Failures != 1 || f.P50Ms == nil || *f.P50Ms != 50 {
		t.Errorf("fetch = %+v", f)
	}
}
