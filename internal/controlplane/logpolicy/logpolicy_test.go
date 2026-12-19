package logpolicy

import (
	"errors"
	"testing"
)

func TestValidate(t *testing.T) {
	for _, level := range []string{"", "TRACE", "DEBUG", "INFO", "WARNING", "ERROR"} {
		if err := (Policy{MinLevel: level}).Validate(); err != nil {
			t.Errorf("min level %q refused: %v", level, err)
		}
	}
	for _, level := range []string{"CRITICAL", "warning", "FATAL", "NOTICE"} {
		err := (Policy{MinLevel: level}).Validate()
		if !errors.Is(err, ErrInvalid) {
			t.Errorf("min level %q: err = %v, want ErrInvalid", level, err)
		}
	}
}

func TestDrops(t *testing.T) {
	cases := []struct {
		min, level string
		want       bool
	}{
		{"", "TRACE", false},
		{"WARNING", "TRACE", true},
		{"WARNING", "DEBUG", true},
		{"WARNING", "INFO", true},
		{"WARNING", "WARNING", false},
		{"WARNING", "ERROR", false},
		{"WARNING", "CRITICAL", false},
		{"ERROR", "WARNING", true},
		{"ERROR", "ERROR", false},
		{"ERROR", "CRITICAL", false},
		{"WARNING", "UNKNOWN", false},
	}
	for _, c := range cases {
		if got := (Policy{MinLevel: c.min}).Drops(c.level); got != c.want {
			t.Errorf("min %q drops %q = %v, want %v", c.min, c.level, got, c.want)
		}
	}
}
