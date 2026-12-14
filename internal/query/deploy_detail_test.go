package query

import (
	"testing"
	"time"
)

func TestFillMinutesZeroFillsEveryMinute(t *testing.T) {
	from := time.Date(2026, 11, 5, 10, 0, 0, 0, time.UTC)
	got := map[int64]deployPoint{from.Add(2 * time.Minute).Unix(): {Requests: 5, P95Ms: 12}}
	pts := fillMinutes(from, from.Add(4*time.Minute), got)
	if len(pts) != 4 {
		t.Fatalf("points = %d", len(pts))
	}
	for i, p := range pts {
		if !p.TS.Equal(from.Add(time.Duration(i) * time.Minute)) {
			t.Errorf("point %d at %v", i, p.TS)
		}
	}
	if pts[2].Requests != 5 || pts[2].P95Ms != 12 || pts[1].Requests != 0 {
		t.Errorf("points = %+v", pts)
	}
	if n := len(fillMinutes(from, from, nil)); n != 0 {
		t.Errorf("an empty window has %d points", n)
	}
}
