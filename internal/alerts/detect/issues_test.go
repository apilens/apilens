package detect

import (
	"math"
	"testing"
	"time"
)

func TestNewIssueQualifies(t *testing.T) {
	tests := []struct {
		name        string
		occurrences uint64
		minutes     int
		want        bool
	}{
		{"5 occurrences in one minute", 5, 1, true},
		{"3 occurrences in one minute then silence", 3, 1, false},
		{"one occurrence a minute for 2 minutes", 2, 2, true},
		{"4 occurrences in one minute", 4, 1, false},
		{"nothing", 0, 0, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := NewIssueQualifies(tt.occurrences, tt.minutes); got != tt.want {
				t.Errorf("NewIssueQualifies(%d, %d) = %v, want %v", tt.occurrences, tt.minutes, got, tt.want)
			}
		})
	}
}

func TestNewIssueBreached(t *testing.T) {
	for _, tt := range []struct {
		name                string
		occurrences, recent uint64
		minutes             int
		want                bool
	}{
		{"qualified and still occurring", 20, 3, 4, true},
		{"qualified, then quiet for the recent minutes", 20, 0, 4, false},
		{"occurring but not yet qualified", 3, 3, 1, false},
	} {
		if got := NewIssueBreached(tt.occurrences, tt.minutes, tt.recent); got != tt.want {
			t.Errorf("%s: NewIssueBreached(%d, %d, %d) = %v, want %v", tt.name, tt.occurrences, tt.minutes, tt.recent, got, tt.want)
		}
	}
}

func steady(n int, v uint64) []uint64 {
	h := make([]uint64, n)
	for i := range h {
		h[i] = v
	}
	return h
}

// A Wednesday, so the weekday weights are fixed.
var escalationNow = time.Date(2026, 12, 9, 10, 30, 0, 0, time.UTC)

func TestEscalationLimit(t *testing.T) {
	old := escalationNow.Add(-30 * 24 * time.Hour)
	week := func(f func(hour int) uint64) []uint64 {
		h := make([]uint64, EscalationHistoryHours)
		for i := range h {
			h[i] = f(i)
		}
		return h
	}
	tests := []struct {
		name      string
		hourly    []uint64
		firstSeen time.Time
		want      float64
		wantOK    bool
	}{
		// avg 10, std 0: spike = 10 + 5*10 = 60, bursty = 10*5 = 50.
		{"steady issue at 10 an hour", steady(EscalationHistoryHours, 10), old, 60, true},
		// A burst of 100 once a day: avg 4.17, cv 4.8, bursty = 100*2 = 200 beats spike.
		{"cron-like issue bursting at 100", week(func(i int) uint64 {
			if i%24 == 3 {
				return 100
			}
			return 0
		}), old, 200, true},
		{"young issue is 10 times its maximum hour", []uint64{5, 5, 60, 5}, escalationNow.Add(-4 * time.Hour), 600, true},
		{"young issue with no history has no limit", nil, escalationNow.Add(-time.Minute), 0, false},
		{"old issue silent all week has no limit", steady(EscalationHistoryHours, 0), old, 0, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := EscalationLimit(tt.hourly, tt.firstSeen, escalationNow)
			if ok != tt.wantOK || math.Abs(got-tt.want) > 1e-6 {
				t.Errorf("EscalationLimit = %v, %v; want %v, %v", got, ok, tt.want, tt.wantOK)
			}
		})
	}
}

func TestEscalationLimitWeighsTheSameWeekdayDouble(t *testing.T) {
	// Hours are oldest first and end at the start of the current hour, so
	// index 0 is exactly 7 days before it and falls on today's weekday.
	h := steady(EscalationHistoryHours, 10)
	h[0] = 24 // one more hour on the same weekday as now
	got, _ := EscalationLimit(h, escalationNow.Add(-30*24*time.Hour), escalationNow)
	flat, _ := EscalationLimit(steady(EscalationHistoryHours, 10), escalationNow.Add(-30*24*time.Hour), escalationNow)
	if got <= flat {
		t.Errorf("limit with a heavier same-weekday hour = %v, want above %v", got, flat)
	}
}
