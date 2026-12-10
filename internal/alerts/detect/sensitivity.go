package detect

// Sensitivity is how readily a Baseline Detector fires. People pick a level;
// the statistics behind it stay hidden.
type Sensitivity string

// The levels. Medium is the default.
const (
	Low    Sensitivity = "low"
	Medium Sensitivity = "medium"
	High   Sensitivity = "high"
)

// ParseSensitivity reads a stored or submitted level.
func ParseSensitivity(s string) (Sensitivity, bool) {
	switch v := Sensitivity(s); v {
	case Low, Medium, High:
		return v, true
	}
	return "", false
}

// ZScore is how many robust standard deviations above the median a seasonal
// Baseline sits.
func (s Sensitivity) ZScore() float64 {
	switch s {
	case Low:
		return 4
	case High:
		return 2.5
	}
	return 3
}

// Significance is how small the one-sided tail of a Client error burst or a
// Traffic drop must be. It is judged every minute for every endpoint, so Medium is
// far stricter than one test would need (ticket 26); High loosens it so the
// ticket 19 scenario fires, Low tightens it.
func (s Sensitivity) Significance() float64 {
	switch s {
	case Low:
		return 1e-10
	case High:
		return 1e-6
	}
	return 1e-8
}

// DropRatio is the share of its expected requests a scope must fall below to
// be a Traffic drop: a quarter at Medium, the same scale as Ratio.
func (s Sensitivity) DropRatio() float64 { return 0.5 / s.Ratio() }

// Ratio is how many times the Baseline a window must reach to count.
func (s Sensitivity) Ratio() float64 {
	switch s {
	case Low:
		return 3
	case High:
		return 1.5
	}
	return 2
}
