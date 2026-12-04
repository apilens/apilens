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
		if got := JudgeLatencyRegression(c.requests, c.p95, c.base, Medium); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

// 270 ms against a 120 ms Baseline is 2.25x: a regression at High (1.5x) and
// Medium (2x), not at Low (3x); 380 ms is 3.2x and a regression at every level.
func TestJudgeLatencyRegressionBySensitivity(t *testing.T) {
	for _, c := range []struct {
		p95  float64
		want map[Sensitivity]bool
	}{
		{270, map[Sensitivity]bool{Low: false, Medium: true, High: true}},
		{190, map[Sensitivity]bool{Low: false, Medium: false, High: true}},
		{380, map[Sensitivity]bool{Low: true, Medium: true, High: true}},
	} {
		for s, want := range c.want {
			if got := JudgeLatencyRegression(50, c.p95, 120, s); got != want {
				t.Errorf("%s at %v ms: got %v, want %v", s, c.p95, got, want)
			}
		}
	}
}
