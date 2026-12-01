package query

import (
	"fmt"
	"math"
	"testing"
)

func TestSortBySpend(t *testing.T) {
	type row struct {
		name string
		s    AISpend
	}
	rows := []row{
		{"unpriced", AISpend{Calls: 900, UnpricedCalls: 900}},
		{"b", AISpend{Calls: 5, CostNUSD: 100}},
		{"a", AISpend{Calls: 5, CostNUSD: 100}},
		{"more-calls", AISpend{Calls: 9, CostNUSD: 100}},
	}
	for i := range 10 {
		rows = append(rows, row{fmt.Sprintf("cheap%02d", i), AISpend{Calls: 1, CostNUSD: uint64(10 + i)}})
	}
	got := sortBySpend(rows, func(r row) AISpend { return r.s }, func(r row) string { return r.name })
	if len(got) != aiTopN {
		t.Fatalf("kept %d rows, want %d", len(got), aiTopN)
	}
	// Cost first, then calls, then name; a row with no known cost sorts after every priced one.
	want := []string{"more-calls", "a", "b", "cheap09", "cheap08", "cheap07", "cheap06", "cheap05", "cheap04", "cheap03"}
	for i, r := range got {
		if r.name != want[i] {
			t.Fatalf("row %d = %s, want %s (all: %v)", i, r.name, want[i], got)
		}
	}
}

func TestQuantileAt(t *testing.T) {
	q := []float64{0, 412.345, math.NaN()}
	if v := quantileAt(q, 1, true); v == nil || *v != 412.3 {
		t.Fatalf("412.345 = %v, want 412.3", v)
	}
	if v := quantileAt(q, 0, true); v == nil || *v != 0 {
		t.Fatalf("a real 0 ms = %v, want 0", v)
	}
	for _, tt := range []struct {
		i    int
		zero bool
	}{{0, false}, {2, true}, {3, true}} {
		if v := quantileAt(q, tt.i, tt.zero); v != nil {
			t.Fatalf("quantileAt(%d, zero=%v) = %v, want nil", tt.i, tt.zero, *v)
		}
	}
}
