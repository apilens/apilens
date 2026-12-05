package detect

import (
	"math"
	"slices"
	"time"
)

// ClientErrorBurst is the first Detector judged against a Baseline: a burst of
// 4xx responses well above the endpoint's normal rate.
const ClientErrorBurst Key = "client_error_burst"

const (
	// LearningPeriod is how long an app's traffic must have been seen before
	// Baseline Detectors run for it.
	LearningPeriod = 24 * time.Hour

	// SeasonalHistory is the history from which the Baseline is the same hour
	// of the week instead of the trailing 24 hours.
	SeasonalHistory = 21 * 24 * time.Hour

	// SeasonalWeeks is how many weeks back the same hour of the week is read.
	SeasonalWeeks = 6

	// MinSeasonalSamples is how many of those weeks must have traffic.
	MinSeasonalSamples = 3

	// ClientBurstWindow is the window Client error burst judges.
	ClientBurstWindow = 5 * time.Minute

	// BurstMinResponses holds at every Sensitivity.
	BurstMinResponses = 10
)

// BaselineMode is where an endpoint's Baseline comes from.
type BaselineMode int

const (
	// Learning: too little history for any Baseline.
	Learning BaselineMode = iota
	// Trailing24h: the 24 hours before the window.
	Trailing24h
	// SameHourOfWeek: the same hour of the week over up to 6 weeks.
	SameHourOfWeek
)

// ModeFor is the Baseline an app environment with this much history gets.
func ModeFor(history time.Duration) BaselineMode {
	switch {
	case history < LearningPeriod:
		return Learning
	case history < SeasonalHistory:
		return Trailing24h
	default:
		return SameHourOfWeek
	}
}

// LearningUntil is when an app environment first seen at firstSeen leaves its
// Learning period.
func LearningUntil(firstSeen time.Time) time.Time { return firstSeen.Add(LearningPeriod) }

// SeasonalRate is the Baseline rate from the weekly rates of the same hour:
// the median plus the Sensitivity's robust standard deviations (1.4826 x
// MAD), so a noisy hour needs a bigger jump to count. ok is false with fewer
// than MinSeasonalSamples weeks.
func SeasonalRate(weekly []float64, s Sensitivity) (rate float64, ok bool) {
	if len(weekly) < MinSeasonalSamples {
		return 0, false
	}
	med := median(weekly)
	dev := make([]float64, len(weekly))
	for i, r := range weekly {
		dev[i] = math.Abs(r - med)
	}
	return med + s.ZScore()*1.4826*median(dev), true
}

// SeasonalMedian is the Baseline of a value judged against a ratio of its
// normal: the median of the weekly values of the same hour. ok is false with
// fewer than MinSeasonalSamples weeks.
func SeasonalMedian(weekly []float64) (value float64, ok bool) {
	if len(weekly) < MinSeasonalSamples {
		return 0, false
	}
	return median(weekly), true
}

func median(v []float64) float64 {
	s := slices.Clone(v)
	slices.Sort(s)
	if n := len(s); n%2 == 1 {
		return s[n/2]
	}
	return (s[len(s)/2-1] + s[len(s)/2]) / 2
}

// JudgeClientErrorBurst reports whether clientErrors 4xx responses out of
// requests are a burst against the Baseline 4xx rate: at least
// BurstMinResponses, at least the Sensitivity's ratio times the Baseline
// rate, and significant in a one-sided binomial test.
func JudgeClientErrorBurst(requests, clientErrors uint64, baseline float64, s Sensitivity) bool {
	if requests == 0 || clientErrors < BurstMinResponses {
		return false
	}
	if float64(clientErrors)/float64(requests) < s.Ratio()*baseline {
		return false
	}
	return BinomialTail(requests, clientErrors, baseline) < s.Significance()
}

// BinomialTail is P(X >= k) for X counting successes in n trials of
// probability p.
func BinomialTail(n, k uint64, p float64) float64 {
	switch {
	case k == 0:
		return 1
	case k > n:
		return 0
	case p >= 1:
		return 1
	}
	p = math.Max(p, 1e-9)
	lgN, _ := math.Lgamma(float64(n) + 1)
	lp, lq := math.Log(p), math.Log1p(-p)
	mean := float64(n) * p
	var sum float64
	for i := k; i <= n; i++ {
		lgI, _ := math.Lgamma(float64(i) + 1)
		lgNI, _ := math.Lgamma(float64(n-i) + 1)
		term := math.Exp(lgN - lgI - lgNI + float64(i)*lp + float64(n-i)*lq)
		sum += term
		if float64(i) > mean && term < 1e-16*sum {
			break
		}
	}
	return math.Min(sum, 1)
}
