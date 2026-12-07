//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestTraceSearch checks finding traces (ADR 0012): the list's "contains a
// span" and "has an LLM call" filters, its keyset cursor under equal sort
// keys, the duration histogram of the same filter, and the span search. A
// second project holds rows that would match everything; none of them may
// show.
func TestTraceSearch(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	// Five traces of one start and one root duration, so only the trace id
	// orders them; t1 calls postgres and redis, t2 stripe, t3 has an LLM call.
	id := func(n int) string { return fmt.Sprintf("%032x", 0xa0+n) }
	span := func(trace, spanID, parent, name, kind string, ms float64) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: trace, SpanID: spanID, ParentSpanID: parent, Name: name, Kind: kind, ServiceName: "storefront", DurationMs: ms,
			Status: "ok", RootMethod: "GET", RootPath: "/orders/{id}", Attribution: "request"}
	}
	dep := func(s pipeline.SpanRow, kind, system, target, operation string) pipeline.SpanRow {
		s.DepKind, s.DepSystem, s.DepTarget, s.DepOperation = kind, system, target, operation
		return s
	}
	var spans []pipeline.SpanRow
	for n := 1; n <= 5; n++ {
		spans = append(spans, span(id(n), fmt.Sprintf("root%d", n), "", "GET /orders/{id}", "server", 70))
	}
	slowRoot := span(id(6), "root6", "", "GET /orders/{id}", "server", 3000)
	failed := dep(span(id(2), "pay2", "root2", "POST api.stripe.com", "http", 30), "http", "http", "api.stripe.com", "POST")
	failed.Status = "error"
	spans = append(spans, slowRoot,
		dep(span(id(1), "pg1", "root1", "SELECT orders", "db", 12), "db", "postgresql", "shop", "SELECT"),
		dep(span(id(1), "pg1b", "root1", "SELECT orders", "db", 20), "db", "postgresql", "shop", "SELECT"),
		dep(span(id(1), "rd1", "root1", "GET cart", "cache", 1), "cache", "redis", "", "GET"),
		failed,
		dep(span(id(6), "pg6", "root6", "select Orders by id", "db", 2500), "db", "postgresql", "shop", "SELECT"),
	)
	// The other project: a trace that matches every filter below.
	const foreign = "cccccccccccccccccccccccccccccccc"
	theirRoot := span(foreign, "rootx", "", "GET /orders/{id}", "server", 70)
	theirDB := dep(span(foreign, "pgx", "rootx", "SELECT orders", "db", 9999), "db", "postgresql", "shop", "SELECT")
	theirRoot.ProjectID, theirRoot.AppID, theirDB.ProjectID, theirDB.AppID = theirs.ProjectID, theirs.AppID, theirs.ProjectID, theirs.AppID
	if err := ins.Spans(ctx, append(spans, theirRoot, theirDB)); err != nil {
		t.Fatal(err)
	}
	llm := func(trace, spanID string) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: trace, SpanID: spanID, ResponseID: "resp-" + spanID, Attribution: "request", Provider: "openai",
			RequestModel: "gpt-4o-mini", ResponseModel: "gpt-4o-mini", Operation: "chat", InputTokens: 10, OutputTokens: 5, Status: "ok", DurationMs: 50}
	}
	// Their LLM call names one of my traces: it must not make that trace "has AI".
	theirCall := llm(id(4), "lx")
	theirCall.ProjectID, theirCall.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{llm(id(3), "l3"), theirCall, func() pipeline.LlmCallRow {
		c := llm(foreign, "ly")
		c.ProjectID, c.AppID = theirs.ProjectID, theirs.AppID
		return c
	}()}); err != nil {
		t.Fatal(err)
	}

	type traces struct {
		Total  uint64 `json:"total"`
		Traces []struct {
			TraceID    string  `json:"trace_id"`
			DurationMs float64 `json:"duration_ms"`
		} `json:"traces"`
		NextCursor string `json:"next_cursor"`
	}
	list := func(t *testing.T, key, query string) traces {
		t.Helper()
		var out traces
		if code := get(key, "/api/v1/traces?range=1h"+query, &out); code != http.StatusOK {
			t.Fatalf("traces%s: status %d", query, code)
		}
		return out
	}
	ids := func(out traces) []string {
		got := []string{}
		for _, r := range out.Traces {
			got = append(got, r.TraceID)
		}
		return got
	}
	same := func(t *testing.T, what string, got, want []string) {
		t.Helper()
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("%s: got %v, want %v", what, got, want)
		}
	}

	t.Run("contains", func(t *testing.T) {
		for _, c := range []struct {
			query string
			want  []string
		}{
			{"&dep_kind=db", []string{id(1), id(6)}},
			{"&dep_system=redis", []string{id(1)}},
			{"&dep_target=api.stripe.com", []string{id(2)}},
			{"&span_kind=http", []string{id(2)}},
			{"&span_kind=server&sort=slowest", []string{id(6), id(1), id(2), id(3), id(4), id(5)}},
			// One span must satisfy all of them: t1 has a db span and a redis span, but no db span on redis.
			{"&dep_kind=db&dep_system=redis", []string{}},
			{"&dep_kind=db&dep_system=postgresql&dep_target=shop&min_duration_ms=1000", []string{id(6)}},
			{"&dep_kind=queue", []string{}},
		} {
			out := list(t, mine.ReadKey, c.query)
			same(t, c.query, ids(out), c.want)
			if out.Total != uint64(len(c.want)) {
				t.Fatalf("%s: total %d, want %d", c.query, out.Total, len(c.want))
			}
		}
		// The other project sees its own trace and nothing of mine.
		same(t, "their db traces", ids(list(t, theirs.ReadKey, "&dep_kind=db")), []string{foreign})
	})

	t.Run("has ai", func(t *testing.T) {
		out := list(t, mine.ReadKey, "&has_ai=true")
		same(t, "has_ai", ids(out), []string{id(3)})
		if out.Total != 1 {
			t.Fatalf("has_ai total %d", out.Total)
		}
		same(t, "has_ai and a dependency", ids(list(t, mine.ReadKey, "&has_ai=true&dep_kind=db")), []string{})
		same(t, "their has_ai", ids(list(t, theirs.ReadKey, "&has_ai=true")), []string{foreign})
	})

	t.Run("cursor", func(t *testing.T) {
		for _, sort := range []string{"latest", "slowest"} {
			want := []string{id(1), id(2), id(3), id(4), id(5), id(6)}
			if sort == "slowest" {
				want = []string{id(6), id(1), id(2), id(3), id(4), id(5)}
			}
			var got []string
			cursor := ""
			for page := 0; page < 10; page++ {
				out := list(t, mine.ReadKey, "&limit=2&sort="+sort+"&cursor="+url.QueryEscape(cursor))
				if out.Total != 6 {
					t.Fatalf("%s page %d: total %d, want 6 on every page", sort, page, out.Total)
				}
				got = append(got, ids(out)...)
				if cursor = out.NextCursor; cursor == "" {
					break
				}
			}
			// Five of the six share start and duration: every one is listed once.
			same(t, sort+" pages", got, want)
		}
		first := list(t, mine.ReadKey, "&limit=2")
		if first.NextCursor == "" {
			t.Fatal("no next_cursor on a page with more behind it")
		}
		if last := list(t, mine.ReadKey, "&limit=6"); last.NextCursor != "" {
			t.Fatalf("next_cursor %q on the last page", last.NextCursor)
		}
		// Offset still pages; a cursor does not mix with it or with another sort, and garbage is refused.
		same(t, "offset", ids(list(t, mine.ReadKey, "&limit=2&offset=2")), []string{id(3), id(4)})
		for _, bad := range []string{"&offset=2&cursor=" + first.NextCursor, "&sort=slowest&cursor=" + first.NextCursor, "&cursor=not-a-cursor", "&cursor=!!"} {
			if code := get(mine.ReadKey, "/api/v1/traces?range=1h"+bad, nil); code != http.StatusUnprocessableEntity {
				t.Fatalf("%s: status %d, want 422", bad, code)
			}
		}
		// A cursor carries no tenant: used with another project's key it pages that project only.
		same(t, "their page after my cursor", ids(list(t, theirs.ReadKey, "&limit=2&cursor="+first.NextCursor)), []string{foreign})
	})

	t.Run("histogram", func(t *testing.T) {
		type histogram struct {
			Total   uint64 `json:"total"`
			Buckets []struct {
				MinMs  float64  `json:"min_ms"`
				MaxMs  *float64 `json:"max_ms"`
				Traces uint64   `json:"traces"`
			} `json:"buckets"`
		}
		read := func(key, query string) histogram {
			t.Helper()
			var out histogram
			if code := get(key, "/api/v1/traces/histogram?range=1h"+query, &out); code != http.StatusOK {
				t.Fatalf("histogram%s: status %d", query, code)
			}
			return out
		}
		filled := func(h histogram) map[float64]uint64 {
			m := map[float64]uint64{}
			for _, b := range h.Buckets {
				if b.Traces > 0 {
					m[b.MinMs] = b.Traces
				}
			}
			return m
		}
		all := read(mine.ReadKey, "")
		if all.Total != 6 || len(all.Buckets) != 16 || all.Buckets[15].MaxMs != nil || all.Buckets[0].MaxMs == nil {
			t.Fatalf("histogram: %+v", all)
		}
		if got := filled(all); len(got) != 2 || got[50] != 5 || got[2000] != 1 {
			t.Fatalf("histogram buckets: %v", got)
		}
		// The filter narrows it; the duration bounds do not, so the chosen bucket stays among the others.
		if got := filled(read(mine.ReadKey, "&dep_kind=db")); len(got) != 2 || got[50] != 1 || got[2000] != 1 {
			t.Fatalf("db histogram: %v", got)
		}
		if got := read(mine.ReadKey, "&min_duration_ms=2000&max_duration_ms=5000"); got.Total != 6 {
			t.Fatalf("histogram under duration bounds: total %d, want 6", got.Total)
		}
		// A bucket's bounds select exactly its traces in the list.
		same(t, "bucket", ids(list(t, mine.ReadKey, "&min_duration_ms=50&max_duration_ms=100")), []string{id(1), id(2), id(3), id(4), id(5)})
		same(t, "last bucket", ids(list(t, mine.ReadKey, "&min_duration_ms=2000&max_duration_ms=5000")), []string{id(6)})
		if code := get(mine.ReadKey, "/api/v1/traces?range=1h&min_duration_ms=100&max_duration_ms=50", nil); code != http.StatusUnprocessableEntity {
			t.Fatalf("max below min: status %d, want 422", code)
		}
		if got := read(mine.ReadKey, "&has_ai=true"); got.Total != 1 {
			t.Fatalf("ai histogram total %d", got.Total)
		}
		if got := read(theirs.ReadKey, ""); got.Total != 1 {
			t.Fatalf("their histogram total %d, want 1", got.Total)
		}
	})

	t.Run("span search", func(t *testing.T) {
		type search struct {
			Searched string `json:"searched"`
			More     bool   `json:"more"`
			Traces   []struct {
				TraceID    string  `json:"trace_id"`
				Matches    uint64  `json:"matches"`
				Errors     uint64  `json:"errors"`
				TotalMs    float64 `json:"total_ms"`
				SpanID     string  `json:"span_id"`
				Name       string  `json:"name"`
				DurationMs float64 `json:"duration_ms"`
				DepSystem  string  `json:"dep_system"`
				Path       string  `json:"path"`
			} `json:"traces"`
		}
		read := func(key, query string) search {
			t.Helper()
			var out search
			if code := get(key, "/api/v1/traces/spans?range=1h"+query, &out); code != http.StatusOK {
				t.Fatalf("span search%s: status %d", query, code)
			}
			return out
		}
		// By name, any letter case; slowest match first, with the trace's matches counted.
		out := read(mine.ReadKey, "&name=ORDERS&dep_kind=db")
		if out.Searched != "stored_spans" || out.More || len(out.Traces) != 2 {
			t.Fatalf("name search: %+v", out)
		}
		if a, b := out.Traces[0], out.Traces[1]; a.TraceID != id(6) || a.SpanID != "pg6" || a.DurationMs != 2500 || a.Matches != 1 ||
			b.TraceID != id(1) || b.SpanID != "pg1b" || b.Matches != 2 || b.TotalMs != 32 || b.DepSystem != "postgresql" || b.Path != "/orders/{id}" {
			t.Fatalf("name search rows: %+v", out.Traces)
		}
		// By dependency, by status, and bounded by the limit.
		if out := read(mine.ReadKey, "&dep_system=http&dep_target=api.stripe.com&status=error"); len(out.Traces) != 1 || out.Traces[0].TraceID != id(2) || out.Traces[0].Errors != 1 {
			t.Fatalf("dependency search: %+v", out)
		}
		if out := read(mine.ReadKey, "&dep_system=http&status=ok"); len(out.Traces) != 0 {
			t.Fatalf("ok stripe calls: %+v", out)
		}
		if out := read(mine.ReadKey, "&span_kind=server&limit=2"); len(out.Traces) != 2 || !out.More || out.Traces[0].TraceID != id(6) {
			t.Fatalf("limited search: %+v", out)
		}
		if out := read(mine.ReadKey, "&name=100%25"); len(out.Traces) != 0 {
			t.Fatalf("a %% in the name is text, not a wildcard: %+v", out)
		}
		// Nothing to search for is refused, not answered with every span.
		if code := get(mine.ReadKey, "/api/v1/traces/spans?range=1h", nil); code != http.StatusUnprocessableEntity {
			t.Fatalf("empty search: status %d, want 422", code)
		}
		// The other project finds its own span only; mine never finds theirs.
		theirsOut := read(theirs.ReadKey, "&name=orders&dep_kind=db")
		if len(theirsOut.Traces) != 1 || theirsOut.Traces[0].TraceID != foreign {
			t.Fatalf("their search: %+v", theirsOut)
		}
		for _, r := range read(mine.ReadKey, "&dep_kind=db").Traces {
			if r.TraceID == foreign || r.DurationMs == 9999 {
				t.Fatalf("a span of another project was found: %+v", r)
			}
		}
	})
}
