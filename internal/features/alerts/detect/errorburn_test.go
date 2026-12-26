package detect

import "testing"

func TestJudgeErrorBurn(t *testing.T) {
	w := func(req, fail uint64) Window { return Window{Requests: req, Failures: fail} }
	tests := []struct {
		name string
		in   Windows
		want bool
	}{
		{"0.1% failures for six hours burns slower than any factor",
			Windows{M5: w(500, 1), M30: w(3000, 3), H1: w(6000, 6), H6: w(36000, 36)}, false},
		{"30% failures in every window breaches the fast pair",
			Windows{M5: w(100, 30), M30: w(600, 180), H1: w(1200, 360), H6: w(7200, 2160)}, true},
		{"a burst only the short windows see needs the long window too",
			Windows{M5: w(100, 30), M30: w(600, 180), H1: w(6000, 180), H6: w(36000, 180)}, false},
		{"a slow burn of 4% for hours breaches the slow pair only",
			Windows{M5: w(100, 4), M30: w(600, 24), H1: w(1200, 48), H6: w(7200, 288)}, true},
		{"recovered: the short window is clean even though the long one still burns",
			Windows{M5: w(100, 0), M30: w(600, 0), H1: w(1200, 360), H6: w(7200, 360)}, false},
		{"low volume: 3 requests with 1 failure is below the minimums",
			Windows{M5: w(3, 1), M30: w(3, 1), H1: w(3, 1), H6: w(3, 1)}, false},
		{"enough requests but fewer than 5 failures is below the minimums",
			Windows{M5: w(20, 4), M30: w(20, 4), H1: w(20, 4), H6: w(20, 4)}, false},
		{"no requests at all is no data, not a breach", Windows{}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, _ := JudgeErrorBurn(tt.in)
			if got != tt.want {
				t.Errorf("JudgeErrorBurn(%+v) = %v, want %v", tt.in, got, tt.want)
			}
		})
	}
}

func TestErrorBurnReportsObservedSuccessRate(t *testing.T) {
	in := Windows{M5: Window{100, 30}, M30: Window{600, 180}, H1: Window{1200, 360}, H6: Window{7200, 2160}}
	_, observed := JudgeErrorBurn(in)
	if observed < 0.699 || observed > 0.701 {
		t.Errorf("observed success rate = %v, want 0.70", observed)
	}
}

func TestWindowsAdd(t *testing.T) {
	a := Windows{M5: Window{1, 1}, H6: Window{10, 2}}
	b := Windows{M5: Window{2, 0}, H6: Window{5, 1}}
	got := a.Add(b)
	if got.M5 != (Window{3, 1}) || got.H6 != (Window{15, 3}) {
		t.Errorf("Add = %+v", got)
	}
}

func TestBelowMinimum(t *testing.T) {
	// The 5-minute and 6-hour windows qualify; the 30-minute and 1-hour ones
	// do not and are what joins the app-level view.
	in := Windows{M5: Window{30, 9}, M30: Window{4, 1}, H1: Window{10, 2}, H6: Window{300, 20}}
	got := in.BelowMinimum()
	want := Windows{M30: Window{4, 1}, H1: Window{10, 2}}
	if got != want {
		t.Errorf("BelowMinimum() = %+v, want %+v", got, want)
	}
}
