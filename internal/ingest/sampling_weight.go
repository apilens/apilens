package ingest

import (
	"math"
	"strconv"
	"strings"

	"github.com/apilens/apilens/internal/ingest/pipeline"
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
// reach to be kept, so the sampling probability is (2^56 - T) / 2^56.
// Without it, the APILens SDKs' member apilens=r:<rate> names the
// probability itself. A tracestate with neither, or with malformed ones,
// weighs 1.
func traceStateWeight(traceState string) float64 {
	th, ok := otelThreshold(traceState)
	if !ok {
		if rate, ok := apilensRate(traceState); ok {
			return sampleRateWeight(&rate)
		}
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

// apilensRate reads the rate of the apilens member of a tracestate,
// apilens=r:<rate>, as the SDKs write it (build_tracestate): a decimal
// number from 0 to 1. Anything else is no rate.
func apilensRate(traceState string) (float64, bool) {
	if !strings.Contains(traceState, "apilens=") {
		return 0, false
	}
	for member := range strings.SplitSeq(traceState, ",") {
		key, value, ok := strings.Cut(strings.TrimSpace(member), "=")
		if !ok || key != "apilens" {
			continue
		}
		digits, ok := strings.CutPrefix(value, "r:")
		// ParseFloat would also take "nan", "inf", "0x1p-2" and "0_5".
		if !ok || digits == "" || strings.Trim(digits, "0123456789.eE+-") != "" {
			return 0, false
		}
		r, err := strconv.ParseFloat(digits, 64)
		if err != nil || r < 0 || r > 1 {
			return 0, false
		}
		return r, true // a tracestate has one apilens member
	}
	return 0, false
}
