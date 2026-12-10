package query

import (
	"math"
	"testing"
)

func TestNewSpanEstimate(t *testing.T) {
	// 10 spans at weight 10 and 5 at weight 1: 105 calls, variance 10 * 90.
	e := newSpanEstimate(15, 105, 900)
	if e.Samples != 15 || e.Estimate != 105 || math.Abs(e.Margin-58.8) > 1e-9 || e.Reliability != reliabilityLow {
		t.Errorf("mixed = %+v", e)
	}
	for _, c := range []struct {
		name               string
		samples            uint64
		estimate, variance float64
		want               string
	}{
		{"every weight 1", 5, 5, 0, reliabilityExact},
		{"every weight 1, many", 5000, 5000, 0, reliabilityExact},
		{"nothing stored", 0, 0, 0, reliabilityExact},
		{"29 samples", 29, 2900, 29 * 9900, reliabilityLow},
		// 100 at weight 2: margin 1.96 * sqrt(200) = 27.7 of 200.
		{"enough samples, narrow margin", 100, 200, 200, reliabilityHigh},
		// 30 at weight 100: margin 1.96 * sqrt(297000) = 1068 of 3000.
		{"enough samples, wide margin", 30, 3000, 297000, reliabilityLow},
		// 400 at weight 100: margin 3901 of 40000.
		{"many heavy samples", 400, 40000, 400 * 9900, reliabilityHigh},
		{"not a number", 3, math.NaN(), math.NaN(), reliabilityLow},
	} {
		if got := newSpanEstimate(c.samples, c.estimate, c.variance).Reliability; got != c.want {
			t.Errorf("%s: reliability = %q, want %q", c.name, got, c.want)
		}
	}
	if got := roundCount(104.5); got != 105 {
		t.Errorf("roundCount = %d", got)
	}
	if got := roundCount(math.NaN()); got != 0 {
		t.Errorf("roundCount(NaN) = %d", got)
	}
}

func TestSpanEstimateSelect(t *testing.T) {
	one := spanEstimateSelect("", "", "project_id = ?")
	if want := "SELECT " + spanEstimateColumns + " FROM api_spans WHERE project_id = ?"; one != want {
		t.Errorf("one row = %q", one)
	}
	grouped := spanEstimateSelect("kind, name", "max(duration_ms)", "project_id = ?")
	if want := "SELECT kind, name, " + spanEstimateColumns + ", max(duration_ms) FROM api_spans WHERE project_id = ? GROUP BY kind, name"; grouped != want {
		t.Errorf("grouped = %q", grouped)
	}
}
