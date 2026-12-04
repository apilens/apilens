package detect

import "testing"

func TestJudgeTrafficDrop(t *testing.T) {
	for _, tc := range []struct {
		name     string
		expected float64
		observed uint64
		want     bool
	}{
		{"300 a minute dropping to 20", 1500, 100, true},
		{"silence of a busy scope", 100, 0, true},
		{"just above the minimum silent scope", 20, 0, true},
		{"silence of a scope expecting 12 is within noise", 12, 0, false},
		{"2 requests an hour never fires", 5.0 / 60 * 2, 0, false},
		{"below the minimum expected", 9, 0, false},
		{"a dip to 42% is not a drop", 12, 5, false},
		{"a dip to 30% is not a drop", 100, 30, false},
		{"under a quarter and significant", 100, 24, true},
		{"under a quarter but within noise", 10, 2, false},
		{"normal traffic", 1500, 1480, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := JudgeTrafficDrop(tc.expected, tc.observed, Medium); got != tc.want {
				t.Errorf("JudgeTrafficDrop(%v, %d) = %v, want %v", tc.expected, tc.observed, got, tc.want)
			}
		})
	}
}

func TestPoissonLowerTail(t *testing.T) {
	for _, tc := range []struct {
		mean float64
		k    uint64
		want float64
	}{
		{1, 0, 0.36788},
		{2, 1, 0.40601},
		{10, 10, 0.58304},
	} {
		got := PoissonLowerTail(tc.mean, tc.k)
		if d := got - tc.want; d > 1e-4 || d < -1e-4 {
			t.Errorf("PoissonLowerTail(%v, %d) = %v, want %v", tc.mean, tc.k, got, tc.want)
		}
	}
}

func TestTrafficDropName(t *testing.T) {
	if got := TrafficDrop.Name(); got != "Traffic drop" {
		t.Errorf("Name = %q", got)
	}
}

// A scope expecting 1000 requests is dropping when it sees fewer than a sixth
// of them at Low, a quarter at Medium and a third at High.
func TestJudgeTrafficDropBySensitivity(t *testing.T) {
	for _, c := range []struct {
		observed uint64
		want     map[Sensitivity]bool
	}{
		{400, map[Sensitivity]bool{Low: false, Medium: false, High: false}},
		{300, map[Sensitivity]bool{Low: false, Medium: false, High: true}},
		{200, map[Sensitivity]bool{Low: false, Medium: true, High: true}},
		{100, map[Sensitivity]bool{Low: true, Medium: true, High: true}},
	} {
		for s, want := range c.want {
			if got := JudgeTrafficDrop(1000, c.observed, s); got != want {
				t.Errorf("%s seeing %d of 1000: got %v, want %v", s, c.observed, got, want)
			}
		}
	}
}
