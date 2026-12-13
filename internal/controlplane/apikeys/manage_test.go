package apikeys

import (
	"errors"
	"slices"
	"testing"
	"time"
)

func TestNormalizeScopes(t *testing.T) {
	for _, tc := range []struct {
		in   []string
		want []string
		err  bool
	}{
		{in: []string{"ingest"}, want: []string{"ingest"}},
		{in: []string{"read", "ingest", "read"}, want: []string{"ingest", "read"}},
		{in: nil, err: true},
		{in: []string{}, err: true},
		{in: []string{"ingest", "admin"}, err: true},
		{in: []string{"INGEST"}, err: true},
	} {
		got, err := NormalizeScopes(tc.in)
		if tc.err {
			if !errors.Is(err, ErrInvalid) {
				t.Errorf("NormalizeScopes(%q) err = %v, want ErrInvalid", tc.in, err)
			}
			continue
		}
		if err != nil || !slices.Equal(got, tc.want) {
			t.Errorf("NormalizeScopes(%q) = %q, %v; want %q", tc.in, got, err, tc.want)
		}
	}
}

func TestDaysLeft(t *testing.T) {
	now := time.Date(2026, 12, 10, 14, 58, 0, 0, time.UTC)
	for d, want := range map[time.Duration]string{
		7 * 24 * time.Hour: "7 days", 6*24*time.Hour + time.Hour: "7 days", 30 * time.Hour: "2 days",
		20 * time.Hour: "1 day", -time.Hour: "1 day",
	} {
		if got := daysLeft(now, now.Add(d)); got != want {
			t.Errorf("daysLeft(+%v) = %q, want %q", d, got, want)
		}
	}
}
