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

// Ratio is how many times the Baseline rate a window must reach to count.
func (s Sensitivity) Ratio() float64 {
	switch s {
	case Low:
		return 3
	case High:
		return 1.5
	}
	return 2
}
