package ingest

import (
	"math"
	"strconv"
	"strings"

	"github.com/apilens/apilens/internal/pipeline"
)

// Span sampling weights (ADR 0018). A stored span stands for 1 / p calls,
// where p is the probability that its request's detail was kept. The SDKs
// send p as sample_rate on every span; OpenTelemetry carries it as the
// rejection threshold of consistent probability sampling in the tracestate.
// Anything that is not a probability weighs 1, and no span weighs more than
// pipeline.MaxSamplingWeight.

// sampleRateWeight is the weight of a span whose SDK reported sample_rate.
// A rate that is missing, not finite, not positive or above 1 weighs 1.
func sampleRateWeight(rate *float64) float64 {
	if rate == nil {
		return 1
	}
	r := *rate
	if math.IsNaN(r) || math.IsInf(r, 0) || r <= 0 || r > 1 {
		return 1
	}
	return pipeline.StoredSamplingWeight(1 / r)
}

// The OpenTelemetry rejection threshold is 56 bits, written as up to 14 hex
// digits with trailing zeros left out.
const (
	otelThresholdDigits = 14
	otelThresholdSpace  = 1 << 56
)

// traceStateWeight is the weight of an OTLP span from its W3C tracestate:
// the member ot=th:<hex> names the threshold T a trace's randomness must
// reach to be kept, so the sampling probability is (2^56 - T) / 2^56. A
// tracestate without the member, or with a malformed one, weighs 1.
func traceStateWeight(traceState string) float64 {
	th, ok := otelThreshold(traceState)
	if !ok {
		return 1
	}
	// 2^56 - T is at least 1 and both are exact in a float64.
	return pipeline.StoredSamplingWeight(otelThresholdSpace / float64(otelThresholdSpace-th))
}

// otelThreshold reads T from the th sub-key of the ot member of a
// tracestate: 1 to 14 hex digits, left-aligned in 56 bits.
func otelThreshold(traceState string) (uint64, bool) {
	if !strings.Contains(traceState, "th:") {
		return 0, false
	}
	for member := range strings.SplitSeq(traceState, ",") {
		key, value, ok := strings.Cut(strings.TrimSpace(member), "=")
		if !ok || key != "ot" {
			continue
		}
		for sub := range strings.SplitSeq(value, ";") {
			digits, ok := strings.CutPrefix(sub, "th:")
			if !ok {
				continue
			}
			if digits == "" || len(digits) > otelThresholdDigits || strings.ContainsAny(digits, "+-_") {
				return 0, false
			}
			v, err := strconv.ParseUint(digits, 16, 64)
			if err != nil {
				return 0, false
			}
			return v << (4 * (otelThresholdDigits - len(digits))), true
		}
		return 0, false // a tracestate has one ot member
	}
	return 0, false
}
