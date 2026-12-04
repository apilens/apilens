package detect

import "testing"

func TestJudgeLatencyRegression(t *testing.T) {
	cases := []struct {
		name      string
		requests  uint64
		p95, base float64
		want      bool
	}{
		{"at 2x", 20, 240, 120, true},
		{"above 2x", 50, 400, 120, true},
		{"just under 2x", 50, 239, 120, false},
		{"5 requests", 5, 900, 120, false},
		{"19 requests", 19, 900, 120, false},
		{"no baseline", 50, 400, 0, false},
	}
	for _, c := range cases {
		if got := JudgeLatencyRegression(c.requests, c.p95, c.base); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}
