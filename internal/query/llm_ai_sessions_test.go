package query

import (
	"testing"
	"time"
)

// A turn: three model steps, each asking for search_docs (the third twice), the tools'
// spans between steps, then the answer; the request that ran it.
func TestBuildTurns(t *testing.T) {
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	cost := uint64(1000)
	step := func(i int, ms float64, tools ...string) aiCallRow {
		c := aiCallRow{TraceID: "tr1", Method: "POST", Path: "/chat"}
		c.Timestamp, c.DurationMs, c.SpanID, c.ToolCalls, c.CostNUSD = at.Add(time.Duration(i)*time.Second), ms, "model"+string(rune('a'+i)), tools, &cost
		c.Usage.Input, c.Usage.Output, c.ID = 100, 10, "id"+string(rune('a'+i))
		return c
	}
	calls := []aiCallRow{
		step(0, 500, "search_docs"),
		step(2, 400, "search_docs"),
		step(4, 300, "search_docs", "search_docs", "get_order"),
		step(6, 800),
	}
	spans := map[string][]sessionSpan{"tr1": {
		{traceID: "tr1", spanID: "req", name: "POST /chat", start: at.Add(-100 * time.Millisecond), durationMs: 8000},
		{traceID: "tr1", spanID: "modela", name: "POST api.openai.com", start: at, durationMs: 500},
		{traceID: "tr1", spanID: "s1", name: "GET search", start: at.Add(600 * time.Millisecond), durationMs: 300},
		{traceID: "tr1", spanID: "s2", name: "SELECT docs", start: at.Add(700 * time.Millisecond), durationMs: 100, failed: true},
		{traceID: "tr1", spanID: "s3", name: "GET orders", start: at.Add(4500 * time.Millisecond), durationMs: 200},
		// Another service handling a request in the same trace: not tool work.
		{traceID: "tr1", spanID: "srv", name: "GET /v2/query", kind: "server", start: at.Add(650 * time.Millisecond), durationMs: 200},
		{traceID: "tr1", spanID: "late", name: "after", start: at.Add(7 * time.Second), durationMs: 50},
	}}
	requests := map[string][]sessionRequest{"tr1": {
		{method: "POST", path: "/other", start: at.Add(-50 * time.Millisecond), id: "other"},
		{method: "POST", path: "/chat", start: at.Add(-100 * time.Millisecond), responseTimeMs: 8000, spanID: "req", id: "req-id"},
	}}
	turns, tools := buildTurns(calls, spans, requests)
	if len(turns) != 1 {
		t.Fatalf("turns = %d", len(turns))
	}
	tr := turns[0]
	if tr.RequestID != "req-id" || len(tr.Steps) != 4 || tr.Calls != 4 || tr.CostNUSD != 4000 {
		t.Fatalf("turn = %+v", tr)
	}
	// Three steps in a row asking for search_docs: possibly looping.
	if !tr.Loop || tr.LoopTool != "search_docs" || tr.LoopRun != 3 {
		t.Fatalf("three search_docs steps in a row should flag a loop: %v %q %d", tr.Loop, tr.LoopTool, tr.LoopRun)
	}
	if got := tr.Steps[2].Tools; len(got) != 2 || got[0] != (aiToolUse{"search_docs", 2}) || got[1] != (aiToolUse{"get_order", 1}) {
		t.Fatalf("grouped tools = %+v", got)
	}
	// After step 1: the two tool spans (overlapping: 600-900 and 700-800 = 300 ms), not the model's or request's own.
	if w := tr.Steps[0].Work; w.Spans != 2 || w.DurationMs != 300 || w.Errors != 1 || w.Names[0] != "GET search" {
		t.Fatalf("work after step 1 = %+v", w)
	}
	if w := tr.Steps[2].Work; w.Spans != 1 || w.Names[0] != "GET orders" {
		t.Fatalf("work after step 3 = %+v", w)
	}
	// The answer step runs until the request ends, so the span after it counts there.
	if w := tr.Steps[3].Work; w.Spans != 1 {
		t.Fatalf("work after the answer = %+v", w)
	}
	if len(tools) != 2 || tools[0] != (aiToolUse{"search_docs", 4}) {
		t.Fatalf("session tools = %+v", tools)
	}
	if tr.ModelMs != 2000 || tr.DurationMs != 6800 {
		t.Fatalf("model %v ms, duration %v ms", tr.ModelMs, tr.DurationMs)
	}
}

// Different tools step to step, and fewer than 15 steps: no loop.
func TestBuildTurnsNoLoop(t *testing.T) {
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	mk := func(i int, tool string) aiCallRow {
		c := aiCallRow{TraceID: "t"}
		c.Timestamp, c.ToolCalls, c.ID = at.Add(time.Duration(i)*time.Second), []string{tool}, string(rune('a'+i))
		return c
	}
	turns, _ := buildTurns([]aiCallRow{mk(0, "a"), mk(1, "b"), mk(2, "a"), mk(3, "c")}, nil, nil)
	if turns[0].Loop {
		t.Fatal("alternating tools are not a loop")
	}
}

// A chain of different tools (A,B then B,C then C,D) is not one tool repeated: no loop.
func TestBuildTurnsChainIsNotALoop(t *testing.T) {
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	mk := func(i int, tools ...string) aiCallRow {
		c := aiCallRow{TraceID: "t"}
		c.Timestamp, c.ToolCalls, c.ID = at.Add(time.Duration(i)*time.Second), tools, string(rune('a'+i))
		return c
	}
	turns, _ := buildTurns([]aiCallRow{mk(0, "a", "b"), mk(1, "b", "c"), mk(2, "c", "d"), mk(3)}, nil, nil)
	if turns[0].Loop {
		t.Fatalf("a chain of tools is not a loop: %q %d", turns[0].LoopTool, turns[0].LoopRun)
	}
}

// A job's turn has no request: its last step's work runs to the trace's last span.
func TestBuildTurnsJobLastStepWork(t *testing.T) {
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	c := aiCallRow{TraceID: "job", JobName: "nightly"}
	c.Timestamp, c.DurationMs, c.ID, c.ToolCalls = at, 100, "j1", []string{"write_report"}
	spans := map[string][]sessionSpan{"job": {{traceID: "job", spanID: "w", name: "PUT s3/report", start: at.Add(300 * time.Millisecond), durationMs: 400}}}
	turns, _ := buildTurns([]aiCallRow{c}, spans, nil)
	if w := turns[0].Steps[0].Work; w.Spans != 1 || w.Names[0] != "PUT s3/report" {
		t.Fatalf("job's last step work = %+v", w)
	}
}
