package detect

import (
	"math"
	"testing"
	"time"
)

func TestBaselineModeByHistory(t *testing.T) {
	day := 24 * time.Hour
	tests := []struct {
		name    string
		history time.Duration
		want    BaselineMode
	}{
		{"an app minutes old is learning", 10 * time.Minute, Learning},
		{"just under 24 hours is still learning", 24*time.Hour - time.Second, Learning},
		{"24 hours uses the trailing 24 hours", 24 * time.Hour, Trailing24h},
		{"two weeks uses the trailing 24 hours", 14 * day, Trailing24h},
		{"just under 3 weeks uses the trailing 24 hours", 21*day - time.Second, Trailing24h},
		{"3 weeks uses the same hour of the week", 21 * day, SameHourOfWeek},
		{"10 weeks uses the same hour of the week", 70 * day, SameHourOfWeek},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := ModeFor(tt.history); got != tt.want {
				t.Errorf("ModeFor(%v) = %v, want %v", tt.history, got, tt.want)
			}
		})
	}
}

func TestLearningUntilIsFirstDataPlus24Hours(t *testing.T) {
	first := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	if got, want := LearningUntil(first), time.Date(2026, 12, 2, 8, 0, 0, 0, time.UTC); !got.Equal(want) {
		t.Errorf("LearningUntil = %v, want %v", got, want)
	}
}

func TestSeasonalRate(t *testing.T) {
	near := func(a, b float64) bool { return math.Abs(a-b) < 1e-9 }
	// Identical weeks: MAD is zero, the baseline is the weekly rate.
	if got, ok := SeasonalRate([]float64{0.2, 0.2, 0.2, 0.2}, Medium); !ok || !near(got, 0.2) {
		t.Errorf("identical weeks = %v, %v; want 0.2", got, ok)
	}
	// A noisy weekly history raises the bar: median 0.02, MAD 0.01.
	got, ok := SeasonalRate([]float64{0.01, 0.02, 0.03, 0.02, 0.04, 0.01}, Medium)
	if !ok || got <= 0.02 {
		t.Errorf("noisy weeks = %v, %v; want above the 0.02 median", got, ok)
	}
	// An outlier week does not drag the median.
	if got, _ := SeasonalRate([]float64{0.02, 0.02, 0.02, 0.9}, Medium); got > 0.05 {
		t.Errorf("one outlier week = %v, want the robust 0.02", got)
	}
	// Fewer than 3 weeks of samples is not seasonal.
	if _, ok := SeasonalRate([]float64{0.02, 0.02}, Medium); ok {
		t.Error("2 samples were enough for a seasonal baseline")
	}
}

func TestJudgeClientErrorBurst(t *testing.T) {
	tests := []struct {
		name                   string
		requests, clientErrors uint64
		baseline               float64
		want                   bool
	}{
		{"2% baseline, 15% with 40 responses in 5 minutes", 267, 40, 0.02, true},
		{"2% baseline, a rise to 3%", 1000, 30, 0.02, false},
		{"8 responses at 100% are below the minimum of 10", 8, 8, 0.02, false},
		{"10 responses at 100% reach the minimum", 10, 10, 0.02, true},
		{"above 2x but not significant for a noisy baseline", 100, 10, 0.05, false},
		{"significant but under 2x the baseline", 100000, 2300, 0.02, false},
		{"no traffic", 0, 0, 0.02, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := JudgeClientErrorBurst(tt.requests, tt.clientErrors, tt.baseline, Medium); got != tt.want {
				t.Errorf("JudgeClientErrorBurst(%d, %d, %v) = %v, want %v", tt.requests, tt.clientErrors, tt.baseline, got, tt.want)
			}
		})
	}
}

func TestBinomialTail(t *testing.T) {
	// P(X >= 3) for n=5, p=0.5 is 16/32.
	if got := BinomialTail(5, 3, 0.5); math.Abs(got-0.5) > 1e-9 {
		t.Errorf("BinomialTail(5,3,0.5) = %v, want 0.5", got)
	}
	// P(X >= 5) for n=5, p=0.1 is 0.1^5.
	if got := BinomialTail(5, 5, 0.1); math.Abs(got-1e-5) > 1e-12 {
		t.Errorf("BinomialTail(5,5,0.1) = %v, want 1e-5", got)
	}
	if got := BinomialTail(5, 0, 0.1); got != 1 {
		t.Errorf("BinomialTail(5,0,0.1) = %v, want 1", got)
	}
}

func TestSeasonalMedianIsNotInflatedByNoise(t *testing.T) {
	if got, ok := SeasonalMedian([]float64{100, 120, 80, 100, 140, 60}); !ok || got != 100 {
		t.Errorf("SeasonalMedian = %v, %v, want 100, true", got, ok)
	}
	if _, ok := SeasonalMedian([]float64{100, 120}); ok {
		t.Error("SeasonalMedian with 2 weeks is ok, want not")
	}
}
