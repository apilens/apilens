package fingerprint

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
)

// MaxStatementChars caps a normalised statement or URL shape.
const MaxStatementChars = 512

var (
	sqlString   = regexp.MustCompile(`'(?:[^'\\]|\\.|'')*'`)
	sqlNumber   = regexp.MustCompile(`(?i)\b(?:0x[0-9a-f]+|[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?)\b`)
	sqlBind     = regexp.MustCompile(`\$[0-9]+|:[A-Za-z_][A-Za-z0-9_]*|%\([A-Za-z0-9_]+\)s|%s|@[A-Za-z_][A-Za-z0-9_]*`)
	sqlInList   = regexp.MustCompile(`(?i)\b(in|values)\s*\(\s*\?(?:\s*,\s*\?)*\s*\)(?:\s*,\s*\(\s*\?(?:\s*,\s*\?)*\s*\))*`)
	sqlSpace    = regexp.MustCompile(`\s+`)
	pathUUID    = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	pathNumeric = regexp.MustCompile(`^[0-9]+$`)
	pathLongHex = regexp.MustCompile(`^[0-9a-fA-F]{16,}$`)
)

// Statement normalises a database statement so that calls differing only in
// their literals read the same: string and numeric literals and bind
// parameters become ?, an IN or VALUES list becomes one (?), and whitespace
// collapses. The result is at most MaxStatementChars characters.
func Statement(s string) string {
	s = sqlString.ReplaceAllString(s, "?")
	s = sqlBind.ReplaceAllString(s, "?")
	s = sqlNumber.ReplaceAllString(s, "?")
	s = sqlInList.ReplaceAllString(s, "$1 (?)")
	s = strings.TrimSpace(sqlSpace.ReplaceAllString(s, " "))
	s = strings.TrimRight(s, "; ")
	return capRunes(s, MaxStatementChars)
}

// PathShape is the shape of a URL path: the query string and fragment are
// dropped, and a segment that is a number, a uuid or 16 or more hex digits
// becomes {id}. It takes a full URL or a bare path and returns the path only.
func PathShape(url string) string {
	p := url
	if i := strings.Index(p, "://"); i >= 0 {
		p = p[i+3:]
		if j := strings.IndexByte(p, '/'); j >= 0 {
			p = p[j:]
		} else {
			p = "/"
		}
	}
	if i := strings.IndexAny(p, "?#"); i >= 0 {
		p = p[:i]
	}
	if p == "" {
		return "/"
	}
	segs := strings.Split(p, "/")
	for i, seg := range segs {
		if pathNumeric.MatchString(seg) || pathUUID.MatchString(seg) || pathLongHex.MatchString(seg) {
			segs[i] = "{id}"
		}
	}
	return capRunes(strings.Join(segs, "/"), MaxStatementChars)
}

// Performance is the Fingerprint of a performance finding: the detector that
// made it and a key naming the endpoint, the dependency and the normalised
// statement or URL shape. Parts are joined as they are: the caller normalises.
func Performance(detector string, key ...string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("v%d|performance|%s|%s", Version, detector, strings.Join(key, "|"))))
	return hex.EncodeToString(sum[:])[:16]
}

func capRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}
