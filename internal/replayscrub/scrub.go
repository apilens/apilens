// Package replayscrub replaces secrets in the recorder events of a session
// replay segment before the segment is stored (ADR 0023). Masking is the
// browser's job; this is the net under it, for secrets with a fixed shape:
// card numbers, tokens, and the patterns an operator adds.
//
// Only the contents of JSON string literals are looked at and changed, and a
// match becomes asterisks of the same length, so a scrubbed payload is the
// same JSON document, byte for byte the same size.
package replayscrub

import (
	"bytes"
	"fmt"
	"regexp"
)

// The rules, as the labels of the counter of replaced matches.
const (
	RuleCard   = "card"
	RuleJWT    = "jwt"
	RuleBearer = "bearer"
	RuleAWSKey = "aws_key"
	RuleCustom = "custom"
)

// Rules lists every rule label.
var Rules = []string{RuleCard, RuleJWT, RuleBearer, RuleAWSKey, RuleCustom}

const (
	// minLiteral is the shortest literal a rule can match in: a 13 digit
	// card number. Most literals of a recording are shorter (tag and
	// attribute names) and are skipped without being read.
	minLiteral = 13

	// MaxPatterns and MaxPatternChars bound the operator's own patterns.
	MaxPatterns     = 20
	MaxPatternChars = 500
)

var (
	jwtRE    = regexp.MustCompile(`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}`)
	bearerRE = regexp.MustCompile(`(?i)\bbearer\s+([A-Za-z0-9._~+/=-]{16,})`)
	awsKeyRE = regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)

	jwtPrefix = []byte("eyJ")
	akia      = []byte("AKIA")
	asia      = []byte("ASIA")
)

// Scrubber holds the compiled rules. It is safe for concurrent use.
type Scrubber struct {
	custom []*regexp.Regexp
}

// Hits counts the matches a scrub replaced, by rule.
type Hits map[string]int

// CompilePatterns compiles an operator's patterns (RE2). A pattern that
// matches the empty string is refused: it would say nothing about what to
// replace.
func CompilePatterns(patterns []string) ([]*regexp.Regexp, error) {
	if len(patterns) > MaxPatterns {
		return nil, fmt.Errorf("%d patterns: at most %d", len(patterns), MaxPatterns)
	}
	out := make([]*regexp.Regexp, 0, len(patterns))
	for _, p := range patterns {
		if len(p) > MaxPatternChars {
			return nil, fmt.Errorf("pattern %.40q...: longer than %d characters", p, MaxPatternChars)
		}
		re, err := regexp.Compile(p)
		if err != nil {
			return nil, fmt.Errorf("pattern %q: %w", p, err)
		}
		if re.MatchString("") {
			return nil, fmt.Errorf("pattern %q matches the empty string", p)
		}
		out = append(out, re)
	}
	return out, nil
}

// New builds a scrubber with the built-in rules and the operator's patterns.
func New(patterns []string) (*Scrubber, error) {
	custom, err := CompilePatterns(patterns)
	if err != nil {
		return nil, err
	}
	return &Scrubber{custom: custom}, nil
}

// Scrub replaces every match inside the string literals of payload, in
// place, and reports how many it replaced per rule (nil when none). payload
// must be valid JSON; its length and structure do not change.
func (s *Scrubber) Scrub(payload []byte) Hits {
	var hits Hits
	hit := func(rule string, n int) {
		if n == 0 {
			return
		}
		if hits == nil {
			hits = Hits{}
		}
		hits[rule] += n
	}
	for i := 0; i < len(payload); i++ {
		if payload[i] != '"' {
			continue
		}
		// The literal runs to the next quote that is not escaped.
		j := i + 1
		for j < len(payload) && payload[j] != '"' {
			if payload[j] == '\\' {
				j++
			}
			j++
		}
		if j > len(payload) {
			j = len(payload)
		}
		if lit := payload[i+1 : j]; len(lit) >= minLiteral {
			hit(RuleCard, scrubCards(lit))
			if bytes.Contains(lit, jwtPrefix) {
				hit(RuleJWT, replaceAll(lit, jwtRE, 0))
			}
			if containsBearer(lit) {
				hit(RuleBearer, replaceAll(lit, bearerRE, 1))
			}
			if bytes.Contains(lit, akia) || bytes.Contains(lit, asia) {
				hit(RuleAWSKey, replaceAll(lit, awsKeyRE, 0))
			}
			for _, re := range s.custom {
				hit(RuleCustom, replaceAll(lit, re, 0))
			}
		}
		i = j
	}
	return hits
}

// replaceAll masks group g of every match of re in lit and returns the
// number of matches that changed something.
func replaceAll(lit []byte, re *regexp.Regexp, g int) int {
	n := 0
	for _, m := range re.FindAllSubmatchIndex(lit, -1) {
		if a, b := m[2*g], m[2*g+1]; a >= 0 && mask(lit[a:b]) {
			n++
		}
	}
	return n
}

// mask turns b into asterisks and reports whether it changed anything. An
// escape sequence is kept: half of one would no longer be JSON. So is an
// asterisk, which makes a second pass over scrubbed text count nothing.
func mask(b []byte) bool {
	changed := false
	for k := 0; k < len(b); k++ {
		switch b[k] {
		case '\\':
			if k+1 < len(b) && b[k+1] == 'u' {
				k += 5
			} else {
				k++
			}
		case '*':
		default:
			b[k] = '*'
			changed = true
		}
	}
	return changed
}

// containsBearer reports whether lit holds the word bearer in any case.
func containsBearer(lit []byte) bool {
	const word = "bearer"
	for i := 0; i+len(word) <= len(lit); i++ {
		if lit[i]|0x20 != 'b' {
			continue
		}
		k := 1
		for k < len(word) && lit[i+k]|0x20 == word[k] {
			k++
		}
		if k == len(word) {
			return true
		}
	}
	return false
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

// cardGroupings are the ways a card number is written with separators.
var cardGroupings = [][]int{{4, 4, 4, 4}, {4, 4, 4, 4, 3}, {4, 6, 5}, {4, 6, 4}}

// scrubCards masks the card numbers in lit and returns how many it found.
func scrubCards(lit []byte) int {
	n := 0
	for i := 0; i < len(lit); i++ {
		if !isDigit(lit[i]) {
			continue
		}
		// A number starts where a digit follows something that is neither a
		// digit nor the decimal point of a number.
		if i > 0 && (isDigit(lit[i-1]) || (lit[i-1] == '.' && i > 1 && isDigit(lit[i-2]))) {
			continue
		}
		end := cardEnd(lit, i)
		if end < 0 {
			// Not a card: go on after this run of digits.
			for i+1 < len(lit) && isDigit(lit[i+1]) {
				i++
			}
			continue
		}
		mask(lit[i:end])
		n++
		i = end - 1
	}
	return n
}

// cardEnd returns where the card number starting at lit[i] ends, or -1 when
// what starts there is not one.
func cardEnd(lit []byte, i int) int {
	if lit[i] < '2' || lit[i] > '6' {
		return -1
	}
	run := i
	for run < len(lit) && isDigit(lit[run]) {
		run++
	}
	// The number ends at end unless more digits follow, directly or after a
	// decimal point. A full stop that ends a sentence is not one.
	closed := func(end int) bool {
		if end == len(lit) {
			return true
		}
		if lit[end] == '.' {
			return end+1 == len(lit) || !isDigit(lit[end+1])
		}
		return !isDigit(lit[end])
	}
	if d := run - i; d >= 13 && d <= 19 {
		if closed(run) && luhn(lit[i:run]) {
			return run
		}
		return -1
	}
	if run-i != 4 || run >= len(lit) || (lit[run] != ' ' && lit[run] != '-') {
		return -1
	}
	sep := lit[run]
	for _, groups := range cardGroupings {
		if end := groupedEnd(lit, i, groups, sep); end > 0 && closed(end) && (end == len(lit) || lit[end] != sep || end+1 == len(lit) || !isDigit(lit[end+1])) && luhn(lit[i:end]) {
			return end
		}
	}
	return -1
}

// groupedEnd returns where digits in the given groups, joined by sep, end
// when lit[i:] starts with exactly that, or -1.
func groupedEnd(lit []byte, i int, groups []int, sep byte) int {
	p := i
	for g, size := range groups {
		if g > 0 {
			if p >= len(lit) || lit[p] != sep {
				return -1
			}
			p++
		}
		for k := 0; k < size; k++ {
			if p >= len(lit) || !isDigit(lit[p]) {
				return -1
			}
			p++
		}
	}
	if p < len(lit) && isDigit(lit[p]) {
		return -1
	}
	return p
}

// luhn checks the digits of b (separators are skipped) against the Luhn
// formula every card number satisfies.
func luhn(b []byte) bool {
	sum, double := 0, false
	for k := len(b) - 1; k >= 0; k-- {
		if !isDigit(b[k]) {
			continue
		}
		d := int(b[k] - '0')
		if double {
			if d *= 2; d > 9 {
				d -= 9
			}
		}
		sum += d
		double = !double
	}
	return sum%10 == 0
}
