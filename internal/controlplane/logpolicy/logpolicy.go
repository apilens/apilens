// Package logpolicy stores the application log policy of each app: which of
// its lines ingest keeps. An app without a stored policy keeps every line.
// ERROR and above are always kept, so no policy can hide them.
package logpolicy

import (
	"errors"
	"fmt"
	"slices"
)

// severity is the OTel severity number each stored level starts at.
var severity = map[string]int{"TRACE": 1, "DEBUG": 5, "INFO": 9, "WARNING": 13, "ERROR": 17, "CRITICAL": 21}

// MinLevels are the levels a policy may set as its minimum, lowest first:
// CRITICAL is left out because ERROR and above are always kept.
var MinLevels = []string{"TRACE", "DEBUG", "INFO", "WARNING", "ERROR"}

// Policy is the log policy of one app.
type Policy struct {
	// MinLevel is the lowest level stored; empty stores every level.
	MinLevel string
}

// ErrInvalid is wrapped by every *InvalidError.
var ErrInvalid = errors.New("logpolicy: invalid policy")

// InvalidError names the first unusable field of a policy.
type InvalidError struct {
	Field  string
	Reason string
}

func (e *InvalidError) Error() string { return fmt.Sprintf("%s: %s", e.Field, e.Reason) }

// Unwrap makes errors.Is(err, ErrInvalid) hold.
func (e *InvalidError) Unwrap() error { return ErrInvalid }

// Validate reports the first unusable field as an *InvalidError.
func (p Policy) Validate() error {
	if p.MinLevel != "" && !slices.Contains(MinLevels, p.MinLevel) {
		return &InvalidError{Field: "min_level", Reason: "must be one of TRACE, DEBUG, INFO, WARNING or ERROR (ERROR and above are always stored), or empty"}
	}
	return nil
}

// Drops reports whether a line of level is not stored. A level the policy
// does not know is stored.
func (p Policy) Drops(level string) bool {
	min, ok := severity[p.MinLevel]
	if !ok {
		return false
	}
	n, ok := severity[level]
	return ok && n < min && n < severity["ERROR"]
}
