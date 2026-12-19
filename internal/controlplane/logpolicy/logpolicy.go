// Package logpolicy stores the application log policy of each app: which of
// its lines ingest keeps. An app without a stored policy keeps every line.
// ERROR and above are always kept, so no policy can hide them.
package logpolicy

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// severity is the OTel severity number each stored level starts at.
var severity = map[string]int{"TRACE": 1, "DEBUG": 5, "INFO": 9, "WARNING": 13, "ERROR": 17, "CRITICAL": 21}

// MinLevels are the levels a policy may set as its minimum, lowest first:
// CRITICAL is left out because ERROR and above are always kept.
var MinLevels = []string{"TRACE", "DEBUG", "INFO", "WARNING", "ERROR"}

// Rule kinds. A logger rule drops the lines of the logger with that name or
// any of its children (urllib3 also drops urllib3.connectionpool). A message
// rule drops the lines whose whole message equals the pattern, or matches it
// when the pattern has * wildcards; both are case-sensitive and see the
// message as it is stored, after redaction.
const (
	KindLogger       = "logger"
	KindMessageExact = "message_exact"
	KindMessageGlob  = "message_glob"
)

// Kinds are the rule kinds.
var Kinds = []string{KindLogger, KindMessageExact, KindMessageGlob}

// Limits of the drop rules of one app.
const (
	MaxRules      = 50
	MaxPatternLen = 256
)

// Rule drops matching lines below ERROR. It never matches an ERROR or
// CRITICAL line, whatever its pattern.
type Rule struct {
	Kind    string `json:"kind"`
	Pattern string `json:"pattern"`
	// MaxLevel, when set, limits the rule to lines at or below that level
	// (TRACE to WARNING); empty applies it to every level below ERROR.
	MaxLevel string `json:"max_level,omitempty"`
}

// Policy is the log policy of one app. Call Compile before Drops when it has
// rules.
type Policy struct {
	// MinLevel is the lowest level stored; empty stores every level.
	MinLevel string
	// Rules drop matching lines below ERROR.
	Rules []Rule

	compiled []compiledRule
}

type compiledRule struct {
	rule  Rule
	max   int
	match func(logger, message string) bool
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
	if len(p.Rules) > MaxRules {
		return &InvalidError{Field: "drops", Reason: fmt.Sprintf("at most %d rules", MaxRules)}
	}
	for i, r := range p.Rules {
		if !slices.Contains(Kinds, r.Kind) {
			return &InvalidError{Field: fmt.Sprintf("drops[%d].kind", i), Reason: "must be logger, message_exact or message_glob"}
		}
		if strings.TrimSpace(r.Pattern) == "" {
			return &InvalidError{Field: fmt.Sprintf("drops[%d].pattern", i), Reason: "must not be empty"}
		}
		if len(r.Pattern) > MaxPatternLen {
			return &InvalidError{Field: fmt.Sprintf("drops[%d].pattern", i), Reason: fmt.Sprintf("at most %d bytes", MaxPatternLen)}
		}
		if r.MaxLevel != "" && !slices.Contains(MinLevels[:4], r.MaxLevel) {
			return &InvalidError{Field: fmt.Sprintf("drops[%d].max_level", i), Reason: "must be TRACE, DEBUG, INFO or WARNING, or empty: a rule never applies to ERROR and above"}
		}
	}
	return nil
}

// Compile prepares the rules for Drops. Do it once when a policy is loaded,
// never per line. The policy must be valid.
func Compile(p Policy) Policy {
	p.compiled = make([]compiledRule, 0, len(p.Rules))
	for _, r := range p.Rules {
		c := compiledRule{rule: r, max: severity["ERROR"] - 1}
		if n, ok := severity[r.MaxLevel]; ok {
			c.max = n
		}
		switch r.Kind {
		case KindLogger:
			c.match = func(logger, _ string) bool {
				return logger == r.Pattern || strings.HasPrefix(logger, r.Pattern+".")
			}
		case KindMessageExact:
			c.match = func(_, message string) bool { return message == r.Pattern }
		case KindMessageGlob:
			re := regexp.MustCompile("(?s)^" + globRegexp(r.Pattern) + "$")
			c.match = func(_, message string) bool { return re.MatchString(message) }
		default:
			continue
		}
		p.compiled = append(p.compiled, c)
	}
	return p
}

// globRegexp turns a pattern whose only wildcard is * into a regexp source.
func globRegexp(pattern string) string {
	parts := strings.Split(pattern, "*")
	for i, part := range parts {
		parts[i] = regexp.QuoteMeta(part)
	}
	return strings.Join(parts, ".*")
}

// Drops reports whether a line is not stored: it is below the minimum level,
// or a rule matches it. A line of ERROR or above, or of a level the policy
// does not know, is stored.
func (p Policy) Drops(level, logger, message string) bool {
	n, ok := severity[level]
	if !ok || n >= severity["ERROR"] {
		return false
	}
	if min, ok := severity[p.MinLevel]; ok && n < min {
		return true
	}
	for _, c := range p.compiled {
		if n <= c.max && c.match(logger, message) {
			return true
		}
	}
	return false
}

// Decode builds the policy of a stored row. Stored rules that no longer
// decode are an error, so the caller can fall back to storing every line.
func Decode(minLevel string, drops []byte) (Policy, error) {
	p := Policy{MinLevel: minLevel}
	if len(drops) > 0 {
		if err := json.Unmarshal(drops, &p.Rules); err != nil {
			return Policy{}, fmt.Errorf("logpolicy: decode drops: %w", err)
		}
	}
	return p, nil
}

// encodeRules is the stored form of rules: always a JSON array.
func encodeRules(rules []Rule) []byte {
	if rules == nil {
		rules = []Rule{}
	}
	b, _ := json.Marshal(rules)
	return b
}
