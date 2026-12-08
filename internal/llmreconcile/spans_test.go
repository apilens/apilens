package llmreconcile

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
)

func testTrace(reqs ...request) *spanTrace {
	t := &spanTrace{trace: trace{bySpan: map[string]request{}, spans: map[string]span{}}, meta: map[string]reqMeta{},
		depID: map[string]bool{}}
	for _, q := range reqs {
		t.requests = append(t.requests, q)
		t.bySpan[q.spanID] = q
	}
	return t
}

// TestDecide (P8.2): a span is linked through the span tree at once, waits
// while the tree does not reach a request, and after Timeout is linked to a
// request of its app that was running, or settled as 'none'.
func TestDecide(t *testing.T) {
	app, other := uuid.New(), uuid.New()
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	at := now.Add(-time.Minute)
	server := request{spanID: "s1", method: "GET", path: "/orders/{id}", consumerID: "acme", appID: app, at: at, durationMs: 500}

	tr := testTrace(server)
	tr.spans["s1"] = span{}
	tr.spans["c1"] = span{parent: "s1"}
	tr.spans["c2"] = span{parent: "c1"}
	tr.spans["lost"] = span{parent: "gone"}
	tr.spans["root"] = span{}

	fresh := func(id string, a uuid.UUID, ts time.Time) pendingSpan {
		return pendingSpan{AppID: a, SpanID: id, Timestamp: ts, ReceivedAt: now.Add(-time.Minute)}
	}
	old := func(id string, a uuid.UUID, ts time.Time) pendingSpan {
		return pendingSpan{AppID: a, SpanID: id, Timestamp: ts, ReceivedAt: now.Add(-Timeout)}
	}

	for _, id := range []string{"s1", "c1", "c2"} {
		attr, req, settle := decide(fresh(id, app, at), tr, now)
		if !settle || attr != attrRequest || req.spanID != "s1" || req.path != "/orders/{id}" || req.consumerID != "acme" {
			t.Errorf("%s: got %q %+v settle=%v, want linked to s1 through the tree", id, attr, req, settle)
		}
	}
	// A broken or request-less tree proves nothing yet.
	for _, id := range []string{"lost", "root"} {
		if attr, _, settle := decide(fresh(id, app, at.Add(100*time.Millisecond)), tr, now); settle {
			t.Errorf("%s: settled as %q before Timeout", id, attr)
		}
	}
	// After Timeout: the request of the same app that was running.
	if attr, req, settle := decide(old("lost", app, at.Add(100*time.Millisecond)), tr, now); !settle || attr != attrRequest || req.spanID != "s1" {
		t.Errorf("lost after Timeout: got %q %+v settle=%v, want the running request", attr, req, settle)
	}
	// Another app, a span outside the request's time, a truncated request
	// read, a trace with nothing stored: 'none', never a guess.
	for name, c := range map[string]struct {
		p pendingSpan
		t *spanTrace
	}{
		"other app":   {old("lost", other, at.Add(100*time.Millisecond)), tr},
		"after it":    {old("lost", app, at.Add(2*time.Second)), tr},
		"before it":   {old("lost", app, at.Add(-time.Second)), tr},
		"no requests": {old("root", app, at), testTrace()},
		"no trace":    {old("root", app, at), nil},
	} {
		if attr, req, settle := decide(c.p, c.t, now); !settle || attr != attrNone || req != (request{}) {
			t.Errorf("%s: got %q %+v settle=%v, want none", name, attr, req, settle)
		}
	}
	cut := testTrace(server)
	cut.spans["lost"] = span{parent: "gone"}
	cut.reqsTruncated = true
	if attr, _, settle := decide(old("lost", app, at.Add(100*time.Millisecond)), cut, now); !settle || attr != attrNone {
		t.Errorf("truncated requests: got %q settle=%v, want none (the time fallback needs every request)", attr, settle)
	}
	if _, _, settle := decide(fresh("x", app, at), nil, now); settle {
		t.Error("a span with no trace settled before Timeout")
	}
}

// TestSummarise (P8.3): dependency spans are grouped under the nearest
// request above them, only for the requests asked for.
func TestSummarise(t *testing.T) {
	edge := request{spanID: "edge", method: "GET", path: "/edge"}
	inner := request{spanID: "inner", method: "POST", path: "/inner"}
	tr := testTrace(edge, inner)
	tr.spans["edge"] = span{}
	tr.spans["call"] = span{parent: "edge"} // the edge's HTTP call to inner
	tr.spans["inner"] = span{parent: "call"}
	add := func(id, parent, kind, system, target, op string, ms float64, failed bool) {
		tr.spans[id] = span{parent: parent}
		tr.deps = append(tr.deps, depSpan{id: id, kind: kind, system: system, target: target, operation: op, ms: ms, failed: failed})
	}
	tr.deps = append(tr.deps, depSpan{id: "call", kind: "http", system: "http", target: "inner.svc", operation: "POST", ms: 40})
	add("q1", "edge", "db", "postgresql", "shop", "SELECT", 5, false)
	add("q2", "edge", "db", "postgresql", "shop", "SELECT", 7, true)
	add("q3", "inner", "db", "postgresql", "shop", "INSERT", 3, false)
	add("q4", "missing", "db", "postgresql", "shop", "SELECT", 100, false) // no request above

	got := summarise(tr, map[string]bool{"edge": true, "inner": true})
	e := got["edge"]
	if len(e) != 2 || e[0].Kind != "http" || e[0].Calls != 1 || e[0].TotalMs != 40 ||
		e[1].Operation != "SELECT" || e[1].Calls != 2 || e[1].Errors != 1 || e[1].TotalMs != 12 || e[1].MaxMs != 7 {
		t.Errorf("edge summary = %+v", e)
	}
	in := got["inner"]
	if len(in) != 1 || in[0].Operation != "INSERT" || in[0].Calls != 1 || in[0].TotalMs != 3 {
		t.Errorf("inner summary = %+v (a span belongs to the nearest request above it)", in)
	}
	if only := summarise(tr, map[string]bool{"inner": true}); len(only) != 1 || only["edge"] != nil {
		t.Errorf("summaries for requests not asked for: %+v", only)
	}
}

func TestSummariseFolds(t *testing.T) {
	q := request{spanID: "r"}
	tr := testTrace(q)
	for i := range maxDepGroups + 20 {
		id := fmt.Sprintf("d%d", i)
		tr.spans[id] = span{parent: "r"}
		tr.deps = append(tr.deps, depSpan{id: id, kind: "db", system: "postgresql", target: fmt.Sprintf("db%d", i),
			operation: "SELECT", ms: float64(i + 1)})
	}
	deps := summarise(tr, map[string]bool{"r": true})["r"]
	if len(deps) != depFoldKeep+1 {
		t.Fatalf("groups = %d, want %d kept and one folded", len(deps), depFoldKeep)
	}
	calls, total := uint32(0), 0.0
	for _, d := range deps {
		calls += d.Calls
		total += d.TotalMs
	}
	n := maxDepGroups + 20
	if calls != uint32(n) || total != float64(n*(n+1)/2) {
		t.Errorf("fold lost calls or time: calls=%d total=%v", calls, total)
	}
	last := deps[len(deps)-1]
	if last.System != depOther || last.Calls != 25 || last.MaxMs != 25 {
		t.Errorf("folded group = %+v, want the 25 smallest as 'other'", last)
	}
}
