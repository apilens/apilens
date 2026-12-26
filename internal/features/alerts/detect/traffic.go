package detect

import (
	"math"
	"time"
)

// TrafficDrop is the Detector that judges silence: an endpoint or app whose
// requests fall far below its Baseline.
const TrafficDrop Key = "traffic_drop"

const (
	// TrafficWindow is the window Traffic drop judges.
	TrafficWindow = 5 * time.Minute

	// TrafficYesterdayMargin is how far either side of the same window
	// yesterday the Baseline reads while the app has less history than
	// SeasonalHistory.
	TrafficYesterdayMargin = 30 * time.Minute

	// TrafficYesterdayDiscount scales yesterday's count down to what is
	// expected: one day is a thin sample, and a weekend follows a weekday.
	TrafficYesterdayDiscount = 0.5

	// TrafficMinExpected is how many requests a scope must expect in the
	// window to be judged, at every Sensitivity.
	TrafficMinExpected = 10.0
)

// JudgeTrafficDrop reports whether observed requests in the window are a drop
// against the expected count: fewer than the Sensitivity's DropRatio of them,
// and few enough that the Baseline rate makes it a chance as small as its
// Significance (judged every minute for every scope, a looser test fires on
// noise, ticket 26). A scope expecting fewer than TrafficMinExpected requests
// is never judged: a quiet endpoint going quiet is not news.
func JudgeTrafficDrop(expected float64, observed uint64, s Sensitivity) bool {
	if expected < TrafficMinExpected || float64(observed) >= s.DropRatio()*expected {
		return false
	}
	return PoissonLowerTail(expected, observed) < s.Significance()
}

// Median is the middle of the values, the mean of the two middle ones for an
// even count.
func Median(v []float64) float64 { return median(v) }

// PoissonLowerTail is P(X <= k) for a Poisson variable with the given mean.
func PoissonLowerTail(mean float64, k uint64) float64 {
	var sum float64
	for i := uint64(0); i <= k; i++ {
		lg, _ := math.Lgamma(float64(i) + 1)
		sum += math.Exp(float64(i)*math.Log(mean) - mean - lg)
	}
	return math.Min(sum, 1)
}
