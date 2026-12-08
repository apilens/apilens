package perfissues

import (
	"fmt"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

// spans builds n calls under one parent, 1 ms apart, each made by fn.
func spans(n int, parent string, fn func(i int) Span) []Span {
	out := make([]Span, n)
	for i := range out {
		s := fn(i)
		s.ParentSpanID = parent
		if s.SpanID == "" {
			s.SpanID = fmt.Sprintf("%s-%03d", parent, i)
		}
		s.Start = t0.Add(time.Duration(i) * time.Millisecond)
		s.RootMethod, s.RootPath = "GET", "/orders"
		out[i] = s
	}
	return out
}

func query(ms float64, stmt string) func(int) Span {
	return func(i int) Span {
		return Span{Name: "SELECT shop", DurationMs: ms, DepKind: "db", DepSystem: "postgresql", DepTarget: "shop", DepOperation: "SELECT", Statement: fmt.Sprintf(stmt, i)}
	}
}

func call(url string) func(int) Span {
	return func(i int) Span {
		return Span{Name: "GET", DurationMs: 20, DepKind: "http", DepSystem: "http", DepTarget: "inventory:8080", DepOperation: "GET", Method: "GET", URL: fmt.Sprintf(url, i)}
	}
}

func TestDetect(t *testing.T) {
	type want struct {
		detector, parent, span, subject string
		calls                           uint32
		totalMs, maxMs                  float64
	}
	for _, c := range []struct {
		name  string
		spans []Span
		want  []want
	}{
		{
			name:  "n plus one: ten queries differing in a literal",
			spans: spans(10, "p", query(5, "SELECT * FROM users WHERE id = %d")),
			want:  []want{{DetectorNPlusOne, "p", "p-000", "SELECT * FROM users WHERE id = ?", 10, 50, 5}},
		},
		{
			name:  "nine queries are below the call threshold",
			spans: spans(9, "p", query(50, "SELECT * FROM users WHERE id = %d")),
		},
		{
			name:  "ten fast queries are below the time threshold",
			spans: spans(10, "p", query(4.9, "SELECT * FROM users WHERE id = %d")),
		},
		{
			name:  "ten different statements are not a group",
			spans: spans(10, "p", query(50, "SELECT * FROM table_%d_x")),
		},
		{
			name:  "the same statement under two parents is two groups, each too small",
			spans: append(spans(6, "p", query(50, "SELECT * FROM users WHERE id = %d")), spans(6, "q", query(50, "SELECT * FROM users WHERE id = %d"))...),
		},
		{
			name: "two parents with a group each are two findings",
			spans: append(spans(10, "p", query(50, "SELECT * FROM users WHERE id = %d")),
				spans(12, "q", query(10, "SELECT * FROM users WHERE id = %d"))...),
			want: []want{
				{DetectorNPlusOne, "p", "p-000", "SELECT * FROM users WHERE id = ?", 10, 500, 50},
				{DetectorNPlusOne, "q", "q-000", "SELECT * FROM users WHERE id = ?", 12, 120, 10},
			},
		},
		{
			name: "no statement text falls back to name and operation",
			spans: spans(10, "p", func(int) Span {
				return Span{Name: "users", DurationMs: 10, DepKind: "db", DepSystem: "mongodb", DepTarget: "shop", DepOperation: "find"}
			}),
			want: []want{{DetectorNPlusOne, "p", "p-000", "find users", 10, 100, 10}},
		},
		{
			name:  "slow query: one second",
			spans: spans(1, "p", query(1000, "SELECT * FROM orders WHERE total > %d")),
			want:  []want{{DetectorSlowQuery, "p", "p-000", "SELECT * FROM orders WHERE total > ?", 1, 1000, 1000}},
		},
		{
			name:  "999 ms is not slow",
			spans: spans(1, "p", query(999, "SELECT * FROM orders WHERE total > %d")),
		},
		{
			name: "a slow query inside an n plus one group is its own finding",
			spans: func() []Span {
				s := spans(10, "p", query(10, "SELECT * FROM users WHERE id = %d"))
				s[7].DurationMs = 1500
				return s
			}(),
			want: []want{
				{DetectorNPlusOne, "p", "p-000", "SELECT * FROM users WHERE id = ?", 10, 1590, 1500},
				{DetectorSlowQuery, "p", "p-007", "SELECT * FROM users WHERE id = ?", 1, 1500, 1500},
			},
		},
		{
			name:  "repeated http call: ids in the path and a query string",
			spans: spans(10, "p", call("http://inventory:8080/items/%d/stock?warehouse=7")),
			want:  []want{{DetectorRepeatedHTTP, "p", "p-000", "GET /items/{id}/stock", 10, 200, 20}},
		},
		{
			name:  "nine http calls are below the threshold",
			spans: spans(9, "p", call("http://inventory:8080/items/%d/stock")),
		},
		{
			name:  "ten different paths are not a group",
			spans: spans(10, "p", call("http://inventory:8080/items/%d/stock/kind-%[1]d-x")),
		},
		{
			name: "another method is another group",
			spans: func() []Span {
				s := spans(10, "p", call("http://inventory:8080/items/%d"))
				s[0].Method = "DELETE"
				return s
			}(),
		},
		{
			name: "spans of other kinds are ignored",
			spans: spans(20, "p", func(int) Span {
				return Span{Name: "GET key", DurationMs: 2000, DepKind: "cache", DepSystem: "redis"}
			}),
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := Detect(c.spans)
			if len(got) != len(c.want) {
				t.Fatalf("got %d findings, want %d: %+v", len(got), len(c.want), got)
			}
			for i, w := range c.want {
				g := got[i]
				if g.Detector != w.detector || g.ParentSpanID != w.parent || g.SpanID != w.span || g.Subject != w.subject ||
					g.Calls != w.calls || g.TotalMs != w.totalMs || g.MaxMs != w.maxMs {
					t.Errorf("finding %d = %+v, want %+v", i, g, w)
				}
				if len(g.Fingerprint) != 16 || g.RootMethod != "GET" || g.RootPath != "/orders" {
					t.Errorf("finding %d: fingerprint %q root %s %s", i, g.Fingerprint, g.RootMethod, g.RootPath)
				}
			}
		})
	}
}

func TestFindingFingerprint(t *testing.T) {
	a := Detect(spans(10, "p", query(50, "SELECT * FROM users WHERE id = %d")))[0]
	b := Detect(spans(15, "other-parent", query(80, "SELECT * FROM users WHERE id = %d")))[0]
	if a.Fingerprint != b.Fingerprint {
		t.Error("the same statement on the same endpoint must share a fingerprint whatever the parent and the count")
	}
	other := spans(10, "p", query(50, "SELECT * FROM users WHERE id = %d"))
	for i := range other {
		other[i].RootPath = "/carts"
	}
	if c := Detect(other)[0]; c.Fingerprint == a.Fingerprint {
		t.Error("another endpoint must have another fingerprint")
	}
	if a.Fingerprint != Fingerprint(DetectorNPlusOne, "GET", "/orders", "postgresql", "shop", "SELECT * FROM users WHERE id = ?") {
		t.Error("fingerprint is not built from detector, endpoint, dependency and statement")
	}
}

func TestDetectIsDeterministic(t *testing.T) {
	in := append(spans(10, "p", query(1200, "SELECT * FROM users WHERE id = %d")), spans(10, "q", call("http://inventory:8080/items/%d"))...)
	first := Detect(in)
	for i := 0; i < 20; i++ {
		got := Detect(in)
		if len(got) != len(first) {
			t.Fatal("finding count changed between runs")
		}
		for j := range got {
			if got[j] != first[j] {
				t.Fatalf("run %d finding %d differs", i, j)
			}
		}
	}
}
