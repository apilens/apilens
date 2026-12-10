package detect

import "testing"

func TestParseSensitivity(t *testing.T) {
	for in, want := range map[string]Sensitivity{"low": Low, "medium": Medium, "high": High} {
		if got, ok := ParseSensitivity(in); !ok || got != want {
			t.Errorf("ParseSensitivity(%q) = %v, %v", in, got, ok)
		}
	}
	if _, ok := ParseSensitivity("extreme"); ok {
		t.Error("ParseSensitivity accepted \"extreme\"")
	}
}

// The levels are 4, 3 and 2.5 robust standard deviations and 3x, 2x and 1.5x
// the Baseline ratio.
func TestSensitivityThresholds(t *testing.T) {
	for _, tt := range []struct {
		s    Sensitivity
		z, r float64
	}{{Low, 4, 3}, {Medium, 3, 2}, {High, 2.5, 1.5}} {
		if tt.s.ZScore() != tt.z || tt.s.Ratio() != tt.r {
			t.Errorf("%s: z %v ratio %v, want %v and %v", tt.s, tt.s.ZScore(), tt.s.Ratio(), tt.z, tt.r)
		}
	}
}

func TestHasSensitivity(t *testing.T) {
	for k, want := range map[Key]bool{
		ErrorBurn: false, NewIssue: false, IssueEscalation: false,
		ClientErrorBurst: true, LatencyRegression: true, TrafficDrop: true,
	} {
		if got := k.HasSensitivity(); got != want {
			t.Errorf("%s.HasSensitivity() = %v, want %v", k, got, want)
		}
	}
}

func TestSeasonalRateBySensitivity(t *testing.T) {
	weekly := []float64{0.01, 0.02, 0.03, 0.02, 0.04, 0.01}
	low, _ := SeasonalRate(weekly, Low)
	med, _ := SeasonalRate(weekly, Medium)
	high, _ := SeasonalRate(weekly, High)
	if !(low > med && med > high) {
		t.Errorf("Baseline rates low %v, medium %v, high %v; want a noisier Baseline for lower Sensitivity", low, med, high)
	}
}

// 5% against a 2% Baseline is 2.5x: a burst at High and Medium, not at Low.
func TestJudgeClientErrorBurstBySensitivity(t *testing.T) {
	for s, want := range map[Sensitivity]bool{Low: false, Medium: true, High: true} {
		if got := JudgeClientErrorBurst(1000, 50, 0.02, s); got != want {
			t.Errorf("%s: JudgeClientErrorBurst = %v, want %v", s, got, want)
		}
	}
}

// 75 of 2000 against a 2% Baseline is a 3.7e-7 tail: only High is loose
// enough to call it, while Medium keeps the ticket 26 budget.
func TestJudgeClientErrorBurstSignificanceBySensitivity(t *testing.T) {
	for s, want := range map[Sensitivity]bool{Low: false, Medium: false, High: true} {
		if got := JudgeClientErrorBurst(2000, 75, 0.02, s); got != want {
			t.Errorf("%s: JudgeClientErrorBurst = %v, want %v", s, got, want)
		}
	}
}
