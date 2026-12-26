package releases

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/apilens/apilens/internal/analytics/endpointdiff"
)

// Release health (ADR 0026): after a release has served MinRequests or
// MinAge of traffic in an environment, it is compared with the previous
// (preferably adopted) release of the same app and environment over the
// same number of requests, and judged:
//
//   - faulty: the 5xx rate rose by at least ServerErrorRiseMin and at least
//     ServerErrorRatio times; or an exception type absent from the previous
//     release's window has at least NewExceptionMinEvents events; or an
//     endpoint that served before (EndpointMinRequests on both sides) now
//     fails (5xx) at least EndpointFailRiseMin more;
//   - watch: p95 rose by at least LatencyRiseRatio and at least
//     LatencyRiseMinMs, without the faulty signals;
//   - healthy: none of that;
//   - unknown: no previous release, or under MinJudgedRequests on a side.
//
// A faulty release opens an Incident (health.go); watch opens nothing.

// Health verdicts (release_environments.health, release_health_checks.verdict).
const (
	HealthUnknown = "unknown"
	HealthHealthy = "healthy"
	HealthWatch   = "watch"
	HealthFaulty  = "faulty"
)

// The thresholds of the verdict, exactly as ADR 0026 sets them.
const (
	// ServerErrorRiseMin is the least rise of the 5xx rate (1 point) ...
	ServerErrorRiseMin = 0.01
	// ServerErrorRatio ... and the factor it must at least grow by.
	ServerErrorRatio = 2.0
	// NewExceptionMinEvents is the events a new exception type needs.
	NewExceptionMinEvents = 10
	// EndpointFailRiseMin is the least rise of an endpoint's 5xx rate (5
	// points).
	EndpointFailRiseMin = 0.05
	// EndpointMinRequests is what an endpoint needs on each side to be
	// judged on its own, so a handful of requests is not a regression.
	EndpointMinRequests = 50
	// LatencyRiseRatio and LatencyRiseMinMs: p95 up 50% and up 50 ms.
	LatencyRiseRatio = 0.5
	LatencyRiseMinMs = 50.0
	// MinJudgedRequests is the least traffic on each side for any verdict
	// but unknown.
	MinJudgedRequests = 50
)

// eps absorbs float rounding at the exact thresholds (1 point, 5 points,
// doubling).
const eps = 1e-9

// The kinds of reason (release_health_checks.reasons[].kind).
const (
	ReasonServerErrors = "server_errors"
	ReasonNewException = "new_exception"
	ReasonEndpoint     = "endpoint"
	ReasonLatency      = "latency"
)

// SideMetrics is one release's traffic in its window.
type SideMetrics struct {
	Requests        uint64  `json:"requests"`
	ClientErrors    uint64  `json:"client_errors"`
	ServerErrors    uint64  `json:"server_errors"`
	Exceptions      uint64  `json:"exceptions"`
	ServerErrorRate float64 `json:"server_error_rate"`
	ClientErrorRate float64 `json:"client_error_rate"`
	P95Ms           float64 `json:"p95_ms"`
}

// withRates fills the rates from the counts.
func (m SideMetrics) withRates() SideMetrics {
	if m.Requests > 0 {
		m.ServerErrorRate = float64(m.ServerErrors) / float64(m.Requests)
		m.ClientErrorRate = float64(m.ClientErrors) / float64(m.Requests)
	}
	return m
}

// ExceptionCount is one exception type (Fingerprint) on both sides.
type ExceptionCount struct {
	FingerprintVersion uint8  `json:"fingerprint_version"`
	Fingerprint        string `json:"fingerprint"`
	// Title names it: the Issue's title, else the Fingerprint.
	Title  string `json:"title"`
	Before uint64 `json:"before"`
	After  uint64 `json:"after"`
}

// Comparison is what a verdict is judged on.
type Comparison struct {
	HasPrevious       bool
	Current, Previous SideMetrics
	Exceptions        []ExceptionCount
	Endpoints         []endpointdiff.Endpoint
}

// Reason is one signal that decided a verdict.
type Reason struct {
	Kind string `json:"kind"`
	// Text says it in plain words ("5xx rate 0.1% → 4.2%").
	Text string `json:"text"`
	// Rule is the rule that fired, in plain words.
	Rule string `json:"rule"`
	// Before and After are the values on each side: a rate (0..1), events
	// or milliseconds, as Unit says. Before is null for a new exception.
	Before *float64 `json:"before"`
	After  float64  `json:"after"`
	Unit   string   `json:"unit" enum:"rate,events,ms"`
	// Endpoint is "METHOD /path" for an endpoint reason.
	Endpoint string `json:"endpoint,omitempty"`
	// Fingerprint and Title name the exception of a new_exception reason.
	Fingerprint string `json:"fingerprint,omitempty"`
	Title       string `json:"title,omitempty"`
}

// Judge decides a release's verdict from c and the reasons behind it.
// Faulty reasons come first (server errors, new exceptions by events,
// endpoints by how much worse); watch has its one latency reason.
func Judge(c Comparison) (string, []Reason) {
	cur, prev := c.Current.withRates(), c.Previous.withRates()
	if !c.HasPrevious || cur.Requests < MinJudgedRequests || prev.Requests < MinJudgedRequests {
		return HealthUnknown, []Reason{}
	}
	reasons := []Reason{}
	if rise := cur.ServerErrorRate - prev.ServerErrorRate; rise+eps >= ServerErrorRiseMin && cur.ServerErrorRate+eps >= ServerErrorRatio*prev.ServerErrorRate {
		b := prev.ServerErrorRate
		reasons = append(reasons, Reason{
			Kind: ReasonServerErrors, Text: fmt.Sprintf("5xx rate %s → %s", pct(b), pct(cur.ServerErrorRate)),
			Rule: "up 1+ pt and doubled", Before: &b, After: cur.ServerErrorRate, Unit: "rate",
		})
	}
	news := slices.Clone(c.Exceptions)
	slices.SortStableFunc(news, func(a, b ExceptionCount) int { return cmp.Compare(b.After, a.After) })
	for _, e := range news {
		if e.Before == 0 && e.After >= NewExceptionMinEvents {
			reasons = append(reasons, Reason{
				Kind: ReasonNewException, Text: "New error " + e.Title, Rule: "new type, 10+ events",
				After: float64(e.After), Unit: "events", Fingerprint: e.Fingerprint, Title: e.Title,
			})
		}
	}
	type worse struct {
		r    Reason
		rise float64
	}
	var ws []worse
	for _, e := range c.Endpoints {
		if e.Change != endpointdiff.Compared || e.Before.Requests < EndpointMinRequests || e.After.Requests < EndpointMinRequests {
			continue
		}
		b, a := e.Before.ServerErrorRate(), e.After.ServerErrorRate()
		if a-b+eps < EndpointFailRiseMin {
			continue
		}
		name := strings.TrimSpace(e.Method + " " + e.Path)
		ws = append(ws, worse{Reason{
			Kind: ReasonEndpoint, Text: name + " failures", Rule: "endpoint fails 5+ pts more",
			Before: &b, After: a, Unit: "rate", Endpoint: name,
		}, a - b})
	}
	slices.SortStableFunc(ws, func(x, y worse) int { return cmp.Compare(y.rise, x.rise) })
	for _, w := range ws {
		reasons = append(reasons, w.r)
	}
	if len(reasons) > 0 {
		return HealthFaulty, reasons
	}
	if prev.P95Ms > 0 {
		if d := cur.P95Ms - prev.P95Ms; d+eps >= LatencyRiseMinMs && d+eps >= LatencyRiseRatio*prev.P95Ms {
			b := prev.P95Ms
			return HealthWatch, []Reason{{
				Kind: ReasonLatency, Text: fmt.Sprintf("p95 %s → %s", ms(b), ms(cur.P95Ms)),
				Rule: "up 50% and 50+ ms", Before: &b, After: cur.P95Ms, Unit: "ms",
			}}
		}
	}
	return HealthHealthy, reasons
}

// pct formats a rate as a percentage with one decimal ("4.2%").
func pct(r float64) string {
	return fmt.Sprintf("%.1f%%", math.Round(r*1000)/10)
}

func ms(v float64) string { return fmt.Sprintf("%.0f ms", v) }

// finiteMs rounds a latency to hundredths; 0 when not finite.
func finiteMs(f float32) float64 {
	v := float64(f)
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*100) / 100
}
