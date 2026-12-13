package query

import "math"

// Estimates over stored spans (ADR 0018). Spans are kept for sampled, failed
// and slow requests only, and each stored span carries sampling_weight, the
// number of calls it stands for. An aggregate over stored spans is therefore
// an estimate: a count is sum(w), a sum is sum(w * x), quantiles are
// weighted. Every such read goes through this file, so they all report the
// same three things beside the number: the stored spans behind it, the 95%
// half-width of the count, and a reliability label.
//
// Estimates never replace an exact number: calls, errors and time per
// dependency come from the request rows (GET /api/v1/dependencies).

// Reliability labels of an estimate.
const (
	reliabilityExact = "exact" // every stored span weighs 1: nothing was extrapolated
	reliabilityHigh  = "high"
	reliabilityLow   = "low" // too few samples, or a margin above a quarter of the estimate
)

const (
	// spanEstimateColumns are the three aggregates an estimate is built from:
	// the stored spans, the estimated count and the Horvitz-Thompson variance
	// of that count. Scan them with spanEstimateScan.dest.
	spanEstimateColumns = `count() AS est_samples, sum(sampling_weight) AS est_count, ` +
		`sum(sampling_weight * sampling_weight - sampling_weight) AS est_variance`
	// spanWeightArg is a span's weight as the integer a weighted quantile takes.
	spanWeightArg = `toUInt32(greatest(1, round(sampling_weight)))`
	// spanQuantiles is the weighted p50, p95 and p99 of the span duration,
	// an Array(Float32). It reads a value some span had, to within 0.4%: a
	// weighted t-digest interpolates between two spans of unlike weight, and
	// so reports a duration no call of a small group ever took.
	spanQuantiles = `arrayMap(x -> toFloat32(x), quantilesBFloat16Weighted(0.5, 0.95, 0.99)(duration_ms, ` + spanWeightArg + `))`

	estimateMinSamples  = 30   // fewer stored spans than this is low
	estimateMaxRelative = 0.25 // a margin above this share of the estimate is low
	estimateZ95         = 1.96
)

// spanEstimateSelect is the estimate read over the stored spans matching
// where: one row, or one per group when group names columns. extra is
// selected after the estimate columns, so a caller scans the group columns,
// then spanEstimateScan.dest, then its own.
func spanEstimateSelect(group, extra, where string) string {
	q := "SELECT "
	if group != "" {
		q += group + ", "
	}
	q += spanEstimateColumns
	if extra != "" {
		q += ", " + extra
	}
	q += " FROM api_spans WHERE " + where
	if group != "" {
		q += " GROUP BY " + group
	}
	return q
}

// spanEstimateScan receives spanEstimateColumns.
type spanEstimateScan struct {
	samples         uint64
	count, variance float64
}

func (e *spanEstimateScan) dest() []any { return []any{&e.samples, &e.count, &e.variance} }

func (e *spanEstimateScan) estimate() spanEstimate {
	return newSpanEstimate(e.samples, e.count, e.variance)
}

// spanEstimate is an estimated count with what says how far to trust it.
type spanEstimate struct {
	Samples     uint64  // stored spans behind the estimate
	Estimate    float64 // sum of their weights
	Margin      float64 // 95% half-width of Estimate
	Reliability string
}

// newSpanEstimate labels an estimate from its aggregates. The variance is
// sum(w*w - w), which is zero exactly when every weight is 1: then the
// estimate is the number of stored spans and nothing was extrapolated.
func newSpanEstimate(samples uint64, estimate, variance float64) spanEstimate {
	if math.IsNaN(estimate) || math.IsInf(estimate, 0) || estimate < 0 {
		estimate = 0
	}
	if math.IsNaN(variance) || math.IsInf(variance, 0) || variance < 0 {
		variance = 0
	}
	e := spanEstimate{Samples: samples, Estimate: estimate, Margin: estimateZ95 * math.Sqrt(variance)}
	switch {
	case variance == 0 && estimate == float64(samples):
		e.Reliability = reliabilityExact
	case samples < estimateMinSamples || e.Margin > estimateMaxRelative*estimate:
		e.Reliability = reliabilityLow
	default:
		e.Reliability = reliabilityHigh
	}
	return e
}

// roundCount is an estimated count as a whole number.
func roundCount(v float64) uint64 {
	if math.IsNaN(v) || v <= 0 {
		return 0
	}
	return uint64(math.Round(v))
}
