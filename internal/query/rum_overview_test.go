package query

import (
	"math"
	"testing"
)

func vitalsOf(lcp, inp, cls, fcp, ttfb float64) rumVitals {
	var v rumVitals
	for name, value := range map[string]float64{"LCP": lcp, "INP": inp, "CLS": cls, "FCP": fcp, "TTFB": ttfb} {
		if value >= 0 {
			v.set(name, value)
		}
	}
	return v
}

func TestRumVitalScore(t *testing.T) {
	for _, c := range rumVitalCurves {
		// The good threshold scores 0.9 and the poor one 0.5, whatever the unit.
		if s := rumVitalScore(c, c.good); math.Abs(s-0.9) > 1e-9 {
			t.Errorf("%s at good = %v", c.name, s)
		}
		if s := rumVitalScore(c, c.poor); math.Abs(s-0.5) > 1e-9 {
			t.Errorf("%s at poor = %v", c.name, s)
		}
		if a, b := rumVitalScore(c, c.good/2), rumVitalScore(c, c.poor*2); a <= 0.9 || b >= 0.5 {
			t.Errorf("%s better than good = %v, worse than poor = %v", c.name, a, b)
		}
	}
	if s := rumVitalScore(rumVitalCurves[2], 0); s != 1 {
		t.Errorf("CLS 0 = %v", s)
	}
}

func TestRumScore(t *testing.T) {
	if _, _, _, ok := rumScore(rumVitals{}); ok {
		t.Error("no vitals scored")
	}
	if score, _, _, _ := rumScore(vitalsOf(2500, 200, 0.1, 1800, 800)); score != 90 {
		t.Errorf("all good = %d", score)
	}
	if score, _, _, _ := rumScore(vitalsOf(4000, 500, 0.25, 3000, 1800)); score != 50 {
		t.Errorf("all poor = %d", score)
	}
	// Only the vitals present count: one poor LCP is a score of 50.
	if score, worst, _, _ := rumScore(vitalsOf(4000, -1, -1, -1, -1)); score != 50 || worst != "LCP" {
		t.Errorf("LCP only = %d %s", score, worst)
	}
	// Weighted: LCP and INP at poor (30 + 30), the rest at good (15 + 15 + 10).
	score, worst, _, _ := rumScore(vitalsOf(4000, 500, 0.1, 1800, 800))
	if want := int(math.Round(100 * (0.5*60 + 0.9*40) / 100)); score != want || worst != "LCP" {
		t.Errorf("mixed = %d %s, want %d LCP", score, worst, want)
	}
}

func TestRankRumPages(t *testing.T) {
	counts := map[string][2]float64{"/": {100, 0}, "/checkout": {40, 3}, "/about": {500, 9}, "/slow": {10, 0}}
	vitals := map[string]*rumVitals{
		"/":         ptrVitals(vitalsOf(1000, -1, -1, -1, -1)),
		"/checkout": ptrVitals(vitalsOf(6000, -1, -1, -1, -1)),
		"/slow":     ptrVitals(vitalsOf(9000, -1, -1, -1, -1)),
	}
	var order []string
	for _, p := range rankRumPages(counts, vitals) {
		order = append(order, p.Page)
	}
	// /checkout: 40 views far past poor beat 10 even slower ones. /about has the most views and
	// errors but no vitals: it comes after the pages that have some.
	if got := order; len(got) != 4 || got[0] != "/checkout" || got[1] != "/slow" || got[2] != "/" || got[3] != "/about" {
		t.Errorf("order = %v", got)
	}
	many := map[string][2]float64{}
	for i := range 15 {
		many[string(rune('a'+i))] = [2]float64{1, 0}
	}
	if got := rankRumPages(many, nil); len(got) != rumOverviewPages || got[0].Page != "a" {
		t.Errorf("capped = %d pages, first %s", len(got), got[0].Page)
	}
}

func ptrVitals(v rumVitals) *rumVitals { return &v }
