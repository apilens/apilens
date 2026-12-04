package detect

import "time"

// LatencyRegression is a Baseline Detector: an endpoint's p95 latency held at
// a multiple of its normal.
const LatencyRegression Key = "latency_regression"

const (
	// LatencyWindow is the window each evaluation judges.
	LatencyWindow = time.Minute

	// LatencyEvaluations is how many evaluations in a row must breach.
	LatencyEvaluations = 3

	// LatencyMultiple is the Medium Sensitivity value: p95 at or above this
	// many times the Baseline breaches.
	LatencyMultiple = 2.0
)

// LatencyNotifyAfter is how long a breach must have lasted when it is
// judged again for the Alert to open: one less interval than evaluations.
const LatencyNotifyAfter = (LatencyEvaluations - 1) * LatencyWindow

// JudgeLatencyRegression reports whether a window of requests with this p95
// (ms) breaches a Baseline p95 (ms). Too few requests are never judged.
func JudgeLatencyRegression(requests uint64, p95, baseline float64) bool {
	return requests >= EndpointMinRequests && baseline > 0 && p95 >= LatencyMultiple*baseline
}
