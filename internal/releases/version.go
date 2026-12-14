// Package releases keeps Releases (ADR 0026): a release is a version of one
// app of a project, found in the data the moment a request, log, span,
// heartbeat, RUM event or deploy names it. CI adds commits, a URL and exact
// deploy times through POST /v1/releases; a minute job stages each release
// per environment by the share of traffic and of live instances it serves.
//
// The package holds the version parsing and ordering every reader shares,
// the ingest-side Registry, the Store behind the CI routes and the adoption
// job.
package releases

import (
	"strconv"
	"strings"
)

// MaxVersionChars is the longest version accepted, the ingest limit on the
// release field of every record.
const MaxVersionChars = 128

// Semver is a version parsed as semantic versioning 2.0.0.
type Semver struct {
	Major, Minor, Patch int64
	// Prerelease is the part after "-" (rc.1 in 1.4.0-rc.1); empty for a
	// release version.
	Prerelease string
	// Build is the part after "+"; it never decides the order.
	Build string
}

// ParseSemver parses v as MAJOR.MINOR.PATCH[-PRERELEASE][+BUILD], with an
// optional leading v or V (v1.4.0). Numeric parts may not have leading
// zeros, identifiers are [0-9A-Za-z-], as the specification says; anything
// else does not parse.
func ParseSemver(v string) (Semver, bool) {
	v = strings.TrimSpace(v)
	if len(v) > 0 && (v[0] == 'v' || v[0] == 'V') {
		v = v[1:]
	}
	var s Semver
	if i := strings.IndexByte(v, '+'); i >= 0 {
		s.Build = v[i+1:]
		if !validIdentifiers(s.Build, false) {
			return Semver{}, false
		}
		v = v[:i]
	}
	if i := strings.IndexByte(v, '-'); i >= 0 {
		s.Prerelease = v[i+1:]
		if !validIdentifiers(s.Prerelease, true) {
			return Semver{}, false
		}
		v = v[:i]
	}
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return Semver{}, false
	}
	nums := [3]int64{}
	for i, p := range parts {
		n, ok := numeric(p)
		if !ok {
			return Semver{}, false
		}
		nums[i] = n
	}
	s.Major, s.Minor, s.Patch = nums[0], nums[1], nums[2]
	return s, true
}

// numeric parses a numeric identifier: digits, no leading zero unless it is
// 0 itself.
func numeric(p string) (int64, bool) {
	if p == "" || (len(p) > 1 && p[0] == '0') {
		return 0, false
	}
	for i := 0; i < len(p); i++ {
		if p[i] < '0' || p[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(p, 10, 64)
	return n, err == nil
}

// validIdentifiers checks dot-separated identifiers; a prerelease's numeric
// identifiers may not have leading zeros.
func validIdentifiers(s string, prerelease bool) bool {
	if s == "" {
		return false
	}
	for _, id := range strings.Split(s, ".") {
		if id == "" {
			return false
		}
		digits := true
		for i := 0; i < len(id); i++ {
			c := id[i]
			switch {
			case c >= '0' && c <= '9':
			case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c == '-':
				digits = false
			default:
				return false
			}
		}
		if prerelease && digits && len(id) > 1 && id[0] == '0' {
			return false
		}
	}
	return true
}

// Compare orders two semantic versions by precedence: -1 when a comes
// before b, 1 after, 0 when they have the same precedence (build metadata
// is ignored).
func (a Semver) Compare(b Semver) int {
	for _, d := range [3]int64{a.Major - b.Major, a.Minor - b.Minor, a.Patch - b.Patch} {
		switch {
		case d < 0:
			return -1
		case d > 0:
			return 1
		}
	}
	return comparePrerelease(a.Prerelease, b.Prerelease)
}

// comparePrerelease: a version without a prerelease comes after one with;
// otherwise identifiers compare left to right, numeric ones numerically and
// before alphanumeric ones, and a shorter list of equal identifiers first.
func comparePrerelease(a, b string) int {
	switch {
	case a == b:
		return 0
	case a == "":
		return 1
	case b == "":
		return -1
	}
	as, bs := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(as) && i < len(bs); i++ {
		x, y := as[i], bs[i]
		if x == y {
			continue
		}
		xn, xNum := numeric(x)
		yn, yNum := numeric(y)
		switch {
		case xNum && yNum:
			if xn < yn {
				return -1
			}
			return 1
		case xNum:
			return -1
		case yNum:
			return 1
		case x < y:
			return -1
		default:
			return 1
		}
	}
	switch {
	case len(as) < len(bs):
		return -1
	case len(as) > len(bs):
		return 1
	}
	return 0
}

// Parsed is the semver columns of a releases row for v: pointers are nil
// when v does not parse.
type Parsed struct {
	Major, Minor, Patch *int64
	Prerelease, Build   string
}

// ParseColumns parses v into the releases row's semver columns.
func ParseColumns(v string) Parsed {
	s, ok := ParseSemver(v)
	if !ok {
		return Parsed{}
	}
	return Parsed{Major: &s.Major, Minor: &s.Minor, Patch: &s.Patch, Prerelease: s.Prerelease, Build: s.Build}
}

// FromColumns rebuilds a Semver from the stored columns; false when the
// version did not parse.
func FromColumns(major, minor, patch *int64, prerelease, build string) (Semver, bool) {
	if major == nil || minor == nil || patch == nil {
		return Semver{}, false
	}
	return Semver{Major: *major, Minor: *minor, Patch: *patch, Prerelease: prerelease, Build: build}, true
}
