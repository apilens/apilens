// Package detect holds what the built-in Detectors decide with (ADR 0016):
// their keys, fixed thresholds and the pure statistics. The alerts engine
// reads the counts from ClickHouse, calls into this package to judge them
// and records the outcome.
package detect

import "time"

// Key names a Detector (alert_events.detector, detector_settings.detector).
type Key string

// The built-in Detectors that exist so far.
const ErrorBurn Key = "error_burn"

// ReleaseCheck is the bad-release check (ADR 0026, internal/features/releases): it
// raises an Alert when a release environment is judged faulty against the
// previous release, and clears it when it no longer is. It is evaluated by
// its own job, not by RunDetectors, and has no Sensitivity.
const ReleaseCheck Key = "release"

// Name is the Detector's name shown to people.
func (k Key) Name() string {
	switch k {
	case ErrorBurn:
		return "Error burn"
	case NewIssue:
		return "New Issue"
	case IssueEscalation:
		return "Issue escalation"
	case ClientErrorBurst:
		return "Client error burst"
	case LatencyRegression:
		return "Latency regression"
	case TrafficDrop:
		return "Traffic drop"
	case ReleaseCheck:
		return "Release check"
	}
	return string(k)
}

// HasSensitivity reports whether the Detector is judged against a Baseline and
// so has a Sensitivity to choose.
func (k Key) HasSensitivity() bool {
	switch k {
	case ClientErrorBurst, LatencyRegression, TrafficDrop:
		return true
	}
	return false
}

const (
	// EndpointMinRequests and EndpointMinFailures are what an endpoint needs
	// in a window to be judged on its own; below either, its counts only
	// join the app-level view.
	EndpointMinRequests = 20
	EndpointMinFailures = 5

	// ErrorBurnTarget is the hidden success target Error burn is judged
	// against.
	ErrorBurnTarget = 0.995
)

// BurnPair is a long and a short window that must both burn faster than
// Factor for Error burn to trigger.
type BurnPair struct {
	Long, Short time.Duration
	Factor      float64
}

// ErrorBurnPairs are the window pairs of Error burn.
var ErrorBurnPairs = []BurnPair{
	{Long: time.Hour, Short: 5 * time.Minute, Factor: 14.4},
	{Long: 6 * time.Hour, Short: 30 * time.Minute, Factor: 6},
}

// Window is what one scope served in one window: requests and server failures.
type Window struct{ Requests, Failures uint64 }

// Qualifies reports whether the window holds enough requests and failures to
// be judged.
func (w Window) Qualifies() bool {
	return w.Requests >= EndpointMinRequests && w.Failures >= EndpointMinFailures
}

// Burn is how many times faster than the target allows the window spends its
// error budget; 0 when it saw no requests.
func (w Window) Burn() float64 {
	if w.Requests == 0 {
		return 0
	}
	return float64(w.Failures) / float64(w.Requests) / (1 - ErrorBurnTarget)
}

// SuccessRate is the share of requests that did not fail.
func (w Window) SuccessRate() float64 {
	if w.Requests == 0 {
		return 1
	}
	return 1 - float64(w.Failures)/float64(w.Requests)
}

// Windows are the four windows Error burn looks at, each ending at the same
// minute: 5 minutes, 30 minutes, 1 hour and 6 hours.
type Windows struct{ M5, M30, H1, H6 Window }

// Add sums two scopes' windows.
func (w Windows) Add(o Windows) Windows {
	add := func(a, b Window) Window { return Window{a.Requests + b.Requests, a.Failures + b.Failures} }
	return Windows{add(w.M5, o.M5), add(w.M30, o.M30), add(w.H1, o.H1), add(w.H6, o.H6)}
}

// BelowMinimum is the part of the windows that is too small to judge on its
// own: each window that does not qualify, the others zeroed. A scope's
// BelowMinimum counts add up into the app-level view.
func (w Windows) BelowMinimum() Windows {
	keep := func(x Window) Window {
		if x.Qualifies() {
			return Window{}
		}
		return x
	}
	return Windows{keep(w.M5), keep(w.M30), keep(w.H1), keep(w.H6)}
}

// JudgeErrorBurn judges a scope: it breaches when both windows of a pair qualify
// and burn faster than the pair's factor. The second result is the observed
// success rate over the breaching pair's long window.
func JudgeErrorBurn(w Windows) (breached bool, observed float64) {
	for _, p := range []struct {
		long, short Window
		factor      float64
	}{
		{w.H1, w.M5, ErrorBurnPairs[0].Factor},
		{w.H6, w.M30, ErrorBurnPairs[1].Factor},
	} {
		if p.long.Qualifies() && p.short.Qualifies() && p.long.Burn() > p.factor && p.short.Burn() > p.factor {
			return true, p.long.SuccessRate()
		}
	}
	return false, w.H1.SuccessRate()
}
