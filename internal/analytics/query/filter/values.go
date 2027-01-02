package filter

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// The value readers: one per kind of field, shared by resolve (which checks
// a value) and the renderer (which prints it), so a value that resolves
// always renders.

// MaxStatusTerms bounds the terms of a status value.
const MaxStatusTerms = 20

// StatusRange is one inclusive status code range.
type StatusRange struct{ Lo, Hi int }

var statusClasses = map[string]StatusRange{"1xx": {100, 199}, "2xx": {200, 299}, "3xx": {300, 399}, "4xx": {400, 499}, "5xx": {500, 599}}

// ParseStatus reads comma-separated codes (404), classes (4xx) and inclusive
// ranges (500-503). It returns no ranges for all.
func ParseStatus(s string) ([]StatusRange, error) {
	s = strings.TrimSpace(s)
	if s == "" || strings.EqualFold(s, "all") {
		return nil, nil
	}
	terms := strings.Split(s, ",")
	if len(terms) > MaxStatusTerms {
		return nil, fmt.Errorf("at most %d status terms", MaxStatusTerms)
	}
	out := make([]StatusRange, 0, len(terms))
	for _, t := range terms {
		t = strings.ToLower(strings.TrimSpace(t))
		if r, ok := statusClasses[t]; ok {
			out = append(out, r)
			continue
		}
		loS, hiS, isRange := strings.Cut(t, "-")
		lo, err := statusCode(loS)
		if err != nil {
			return nil, err
		}
		hi := lo
		if isRange {
			if hi, err = statusCode(hiS); err != nil {
				return nil, err
			}
			if hi < lo {
				return nil, fmt.Errorf("status range %q is reversed", t)
			}
		}
		out = append(out, StatusRange{lo, hi})
	}
	return out, nil
}

func statusCode(s string) (int, error) {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || n < 100 || n > 599 {
		return 0, fmt.Errorf("%q is not a status code (100-599), class (1xx-5xx) or range (500-503)", s)
	}
	return n, nil
}

// LevelRanges are the status ranges of each level.
var LevelRanges = map[string]StatusRange{"success": {100, 399}, "warning": {400, 499}, "error": {500, 599}}

// Bound reads a non-negative number.
func Bound(field, s string) (float64, error) {
	n, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("filter %s takes a number of at least 0, not %q", field, s)
	}
	return n, nil
}

// Between reads the bounds of a between condition: two values, or one a-b
// (a..b for an extracted field, whose values may be negative).
func Between(c Cond, f *schema.Field) (float64, float64, error) {
	extracted := signed(f)
	var loS, hiS string
	if len(c.Values) >= 2 {
		loS, hiS = c.Values[0], c.Values[1]
	} else {
		var ok bool
		v := c.Value()
		if extracted {
			if loS, hiS, ok = strings.Cut(v, ".."); !ok {
				loS, hiS, ok = strings.Cut(v, "-")
			}
		} else {
			loS, hiS, ok = strings.Cut(v, "-")
		}
		if !ok {
			if extracted {
				return 0, 0, fmt.Errorf("filter %s:between takes a-b (or a..b for negatives), not %q", c.Field, v)
			}
			return 0, 0, fmt.Errorf("filter %s:between takes a-b, not %q", c.Field, v)
		}
	}
	if extracted {
		lo, err1 := strconv.ParseFloat(strings.TrimSpace(loS), 64)
		hi, err2 := strconv.ParseFloat(strings.TrimSpace(hiS), 64)
		if err1 != nil || err2 != nil || hi < lo {
			return 0, 0, fmt.Errorf("filter %s:between takes a-b (or a..b for negatives), not %q", c.Field, strings.Join(c.Values, " and "))
		}
		return lo, hi, nil
	}
	lo, err := Bound(c.Field, loS)
	if err != nil {
		return 0, 0, err
	}
	hi, err := Bound(c.Field, hiS)
	if err != nil {
		return 0, 0, err
	}
	if hi < lo {
		return 0, 0, fmt.Errorf("filter %s:between %q is reversed", c.Field, strings.Join(c.Values, "-"))
	}
	return lo, hi, nil
}

// signed reports whether f's numbers may be negative: a field ingest
// extracted or an attribute, whose values are whatever the app sent.
func signed(f *schema.Field) bool {
	return f.Match == schema.MatchExtracted || f.Match == schema.MatchAttribute
}

// Number reads the value of a gt, gte, lt or lte condition.
func Number(c Cond, f *schema.Field) (float64, error) {
	if signed(f) {
		n, err := strconv.ParseFloat(strings.TrimSpace(c.Value()), 64)
		if err != nil {
			return 0, fmt.Errorf("filter %s:%s takes a number, not %q", c.Field, legacyOrOp(c.Op), c.Value())
		}
		return n, nil
	}
	return Bound(c.Field, c.Value())
}

func legacyOrOp(op schema.Op) string {
	if n := legacyName(op); n != "" {
		return n
	}
	return string(op)
}

// Check reports whether c's value suits f: the error a render would meet,
// found before any SQL is built.
func Check(c Cond, f *schema.Field) error {
	switch c.Op {
	case schema.OpExists:
		return nil
	case schema.OpBetween:
		_, _, err := Between(c, f)
		return err
	case schema.OpGt, schema.OpGte, schema.OpLt, schema.OpLte:
		_, err := Number(c, f)
		return err
	}
	if c.Value() == "" {
		if f.TakesEmpty(c.Op) {
			return nil
		}
		return fmt.Errorf("filter %s has no value", c.Field)
	}
	switch f.Match {
	case schema.MatchUUID:
		if _, err := uuid.Parse(c.Value()); err != nil {
			what := "a UUID"
			if c.Field == "app" {
				what = "an app id"
			}
			return fmt.Errorf("filter %s takes %s, not %q", c.Field, what, c.Value())
		}
	case schema.MatchStatus:
		r, err := ParseStatus(c.Value())
		if err != nil {
			return err
		}
		if len(r) == 0 {
			return fmt.Errorf("filter status takes a code, class or range, not %q", c.Value())
		}
	case schema.MatchLevel:
		if _, ok := LevelRanges[strings.ToLower(c.Value())]; !ok {
			return fmt.Errorf("filter level takes success, warning or error, not %q", c.Value())
		}
	case schema.MatchBool:
		switch strings.ToLower(c.Value()) {
		case "true", "false":
		default:
			return fmt.Errorf("filter %s takes true or false, not %q", c.Field, c.Value())
		}
	}
	return nil
}
