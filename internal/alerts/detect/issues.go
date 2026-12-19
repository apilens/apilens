package detect

import (
	"math"
	"time"
)

// The Issue Detectors (ticket 14). Both judge with fixed thresholds, so they
// run during the Learning period too.
const (
	NewIssue        Key = "new_issue"
	IssueEscalation Key = "issue_escalation"
)

const (
	// NewIssueOccurrences is how many occurrences a never-seen Fingerprint
	// needs to raise an Alert on its own.
	NewIssueOccurrences = 5
	// NewIssueMinutes is how many separate minutes a never-seen Fingerprint
	// must keep occurring in to raise an Alert with fewer occurrences.
	NewIssueMinutes = 2
	// NewIssueWindow is how long an Issue counts as new, from its first
	// occurrence; its Alert resolves when the window passes.
	NewIssueWindow = time.Hour
	// NewIssueRecent is how long a qualified new Issue's Alert stays breached
	// after its last occurrence: an Issue that stopped occurring clears
	// instead of holding its Incident open for the rest of NewIssueWindow.
	NewIssueRecent = 5 * time.Minute

	// EscalationHistoryHours is the hourly counts of the previous week that
	// the limits are computed from.
	EscalationHistoryHours = 7 * 24
	// EscalationRecompute is how often an Issue's limit is recomputed.
	EscalationRecompute = 24 * time.Hour
	// EscalationMatureAge is the age from which an Issue gets the spike and
	// bursty limits; younger Issues get a multiple of their maximum hour.
	EscalationMatureAge = 7 * 24 * time.Hour
	youngIssueFactor    = 10
)

// NewIssueQualifies reports whether a never-seen Fingerprint has occurred
// enough to raise an Alert: 5 occurrences, or occurrences in 2 separate
// minutes.
func NewIssueQualifies(occurrences uint64, minutes int) bool {
	return occurrences >= NewIssueOccurrences || minutes >= NewIssueMinutes
}

// NewIssueBreached reports whether a new Issue's Alert is breached: it
// qualified (NewIssueQualifies) and occurred in the last NewIssueRecent.
func NewIssueBreached(occurrences uint64, minutes int, recent uint64) bool {
	return NewIssueQualifies(occurrences, minutes) && recent > 0
}

// EscalationLimit is the hourly occurrence limit of an Issue, after Sentry's
// escalating-issues algorithm. hourly holds the counts of the hours before the
// current one, oldest first, the last ending at the start of now's hour;
// missing hours are zeros.
//
// An Issue younger than 7 days gets 10 times its maximum hour. An older one
// gets the larger of the spike limit (the weighted average plus a multiple of
// the mean, clamped to 5-8 times it; the average weighs hours on now's weekday
// twice) and the bursty limit (the maximum hour times a factor of 2-5 that
// falls as the coefficient of variation grows). ok is false when there is no
// positive limit to judge by.
func EscalationLimit(hourly []uint64, firstSeen, now time.Time) (limit float64, ok bool) {
	if len(hourly) == 0 {
		return 0, false
	}
	var peak, sum float64
	for _, h := range hourly {
		peak = math.Max(peak, float64(h))
		sum += float64(h)
	}
	if peak == 0 {
		return 0, false
	}
	if now.Sub(firstSeen) < EscalationMatureAge {
		return youngIssueFactor * peak, true
	}

	n := float64(len(hourly))
	mean := sum / n
	var squares float64
	for _, h := range hourly {
		squares += (float64(h) - mean) * (float64(h) - mean)
	}
	var std float64
	if len(hourly) > 1 {
		std = math.Sqrt(squares / (n - 1))
	}

	hourStart := now.UTC().Truncate(time.Hour)
	var weighted, weights float64
	for i, h := range hourly {
		w := 1.0
		if hourStart.Add(-time.Duration(len(hourly)-i)*time.Hour).Weekday() == now.UTC().Weekday() {
			w = 2
		}
		weighted += w * float64(h)
		weights += w
	}
	spike := weighted/weights + clamp((mean+5*std)/mean, 5, 8)*mean
	bursty := peak * clamp(5*math.Exp(-0.65*std/mean), 2, 5)
	return math.Max(spike, bursty), true
}

func clamp(v, lo, hi float64) float64 { return math.Min(math.Max(v, lo), hi) }
