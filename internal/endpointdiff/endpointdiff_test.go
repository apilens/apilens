package endpointdiff

import "testing"

func TestRegressionWeighsErrorRateAndP95InSteps(t *testing.T) {
	side := func(req uint64, rate, p95 float64) Stats {
		return Stats{Requests: req, ErrorRate: rate, P95Ms: p95}
	}
	cases := []struct {
		name   string
		b, a   Stats
		expect float64
	}{
		{"no traffic before", side(0, 0, 0), side(10, 0.5, 100), 0},
		{"no traffic after", side(10, 0.5, 100), side(0, 0, 0), 0},
		{"error rate up 1 pp is two steps", side(100, 0.01, 100), side(100, 0.02, 100), 2},
		{"p95 doubled is ten steps", side(100, 0, 100), side(100, 0, 200), 10},
		{"a 3 ms move is noise however relative", side(100, 0, 2), side(100, 0, 5), 0},
		{"better on both is negative", side(100, 0.05, 100), side(100, 0.04, 80), -2},
	}
	for _, c := range cases {
		got := Regression(c.b, c.a)
		if d := got - c.expect; d > 1e-9 || d < -1e-9 {
			t.Errorf("%s: regression = %v, want %v", c.name, got, c.expect)
		}
	}
}

func TestSortPutsTheWorstFirstThenNewThenGone(t *testing.T) {
	ep := func(path, change string, b, a Stats) Endpoint {
		return Endpoint{Method: "GET", Path: path, Change: change, Before: b, After: a}
	}
	es := []Endpoint{
		ep("/gone-small", "gone", Stats{Requests: 2}, Stats{}),
		ep("/flat", "compared", Stats{Requests: 100, P95Ms: 50}, Stats{Requests: 100, P95Ms: 50}),
		ep("/new", "new", Stats{}, Stats{Requests: 7}),
		ep("/slower", "compared", Stats{Requests: 100, P95Ms: 50}, Stats{Requests: 100, P95Ms: 150}),
		ep("/gone-big", "gone", Stats{Requests: 40}, Stats{}),
		ep("/erroring", "compared", Stats{Requests: 100}, Stats{Requests: 100, ErrorRate: 0.02}),
		ep("/faster", "compared", Stats{Requests: 100, P95Ms: 150}, Stats{Requests: 100, P95Ms: 50}),
	}
	Sort(es)
	want := []string{"/slower", "/erroring", "/flat", "/faster", "/new", "/gone-big", "/gone-small"}
	for i, p := range want {
		if es[i].Path != p {
			t.Fatalf("order = %v, want %v", paths(es), want)
		}
	}
}

func paths(es []Endpoint) []string {
	out := make([]string, len(es))
	for i, e := range es {
		out[i] = e.Path
	}
	return out
}
