// Package inboundfilters is the per-project inbound filters: rules the
// ingest edge applies to request records before anything is stored or
// counted. A record that matches is dropped and counted by reason in the
// per-app ingest counters (filtered_health_check, filtered_bot,
// filtered_localhost, filtered_path, filtered_ip). Only request records are
// filtered; spans and logs always pass.
//
// Three built-in filters are switched on or off (health checks, bots,
// localhost) and two lists add the project's own rules (path globs, client
// IPs or CIDR ranges).
package inboundfilters

import (
	"fmt"
	"net/netip"
	"regexp"
	"strings"
)

// Limits of the custom lists.
const (
	// MaxRules bounds the entries of each list.
	MaxRules = 50
	// MaxPathLen bounds one path pattern, in bytes.
	MaxPathLen = 200
	// MaxIPLen bounds one IP or CIDR range, in bytes.
	MaxIPLen = 64
)

// Reasons a record is dropped, the rejection reasons of the ingest counters.
const (
	ReasonHealthCheck = "filtered_health_check"
	ReasonBot         = "filtered_bot"
	ReasonLocalhost   = "filtered_localhost"
	ReasonPath        = "filtered_path"
	ReasonIP          = "filtered_ip"
)

// Reasons lists every filter reason, in the order the filters are tried.
var Reasons = []string{ReasonHealthCheck, ReasonBot, ReasonLocalhost, ReasonPath, ReasonIP}

// IsReason reports whether reason is one of the filter reasons.
func IsReason(reason string) bool { return strings.HasPrefix(reason, "filtered_") }

// HealthCheckPaths are the paths the health_checks filter drops, matched
// against the whole path (no prefix), case-insensitively, with or without a
// trailing slash.
var HealthCheckPaths = []string{
	"/health", "/healthz", "/healthcheck", "/health-check", "/ready", "/readyz", "/live", "/livez", "/ping", "/status",
}

// BotSignatures are the user agent fragments (lower case) the bots filter
// drops: search engine crawlers and uptime monitors. Headless browsers are
// not bots.
var BotSignatures = []string{
	"googlebot", "bingbot", "crawler", "spider", "bot/", "uptimerobot", "pingdom", "statuscake", "betteruptime", "better uptime",
	"datadog synthetics", "datadog/synthetics",
}

// Filters are the inbound filters of a project.
type Filters struct {
	HealthChecks bool
	Bots         bool
	Localhost    bool
	Paths        []string
	IPs          []string
}

// Defaults are the filters of a project that never saved any.
func Defaults() Filters {
	return Filters{HealthChecks: true, Bots: true, Localhost: false, Paths: []string{}, IPs: []string{}}
}

// InvalidRuleError names the first unusable entry of a custom list.
type InvalidRuleError struct {
	Field  string // paths or ips
	Index  int
	Reason string
}

func (e *InvalidRuleError) Error() string {
	return fmt.Sprintf("%s[%d]: %s", e.Field, e.Index, e.Reason)
}

// Normalize trims every entry, drops empty and duplicate ones and checks the
// rest: a path must start with "/" and fit MaxPathLen; an IP must be an
// address or a CIDR range (stored in canonical form, a range masked to its
// network). It returns the cleaned filters or an *InvalidRuleError.
func (f Filters) Normalize() (Filters, error) {
	out := Filters{HealthChecks: f.HealthChecks, Bots: f.Bots, Localhost: f.Localhost}
	var err error
	if out.Paths, err = normalizeList("paths", f.Paths, normalizePath); err != nil {
		return Filters{}, err
	}
	if out.IPs, err = normalizeList("ips", f.IPs, normalizeIP); err != nil {
		return Filters{}, err
	}
	return out, nil
}

func normalizeList(field string, in []string, check func(string) (string, string)) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for i, raw := range in {
		v := strings.TrimSpace(raw)
		if v == "" {
			continue
		}
		v, reason := check(v)
		if reason != "" {
			return nil, &InvalidRuleError{Field: field, Index: i, Reason: reason}
		}
		if seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	if len(out) > MaxRules {
		return nil, &InvalidRuleError{Field: field, Index: MaxRules, Reason: fmt.Sprintf("at most %d entries", MaxRules)}
	}
	return out, nil
}

func normalizePath(p string) (string, string) {
	if len(p) > MaxPathLen {
		return "", fmt.Sprintf("longer than %d characters", MaxPathLen)
	}
	if !strings.HasPrefix(p, "/") {
		return "", "must start with /"
	}
	if strings.ContainsAny(p, " \t\r\n?#") {
		return "", "must not contain spaces, ? or #"
	}
	if strings.Contains(p, "***") {
		return "", "use * within a segment or ** across segments"
	}
	return p, ""
}

func normalizeIP(s string) (string, string) {
	if len(s) > MaxIPLen {
		return "", "not an IP address or CIDR range"
	}
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return "", "not an IP address or CIDR range"
		}
		return p.Masked().String(), ""
	}
	a, err := netip.ParseAddr(s)
	if err != nil {
		return "", "not an IP address or CIDR range"
	}
	return a.Unmap().String(), ""
}

// Request is what the filters look at in a request record.
type Request struct {
	// Path is the route template (or the path when there is none).
	Path string
	// RawPath is the exact URL path, with an optional query string.
	RawPath   string
	UserAgent string
	// IP is the client address, optionally with a port.
	IP string
}

// Matcher is compiled filters. It is immutable and safe for concurrent use;
// the nil Matcher drops nothing.
type Matcher struct {
	healthChecks, bots, localhost bool
	paths                         []*regexp.Regexp
	prefixes                      []netip.Prefix
}

// Default is the matcher of the defaults.
var Default = MustCompile(Defaults())

// MustCompile is Compile for filters known to be valid.
func MustCompile(f Filters) *Matcher {
	m, err := Compile(f)
	if err != nil {
		panic(err)
	}
	return m
}

// Compile builds the matcher of f, after Normalize.
func Compile(f Filters) (*Matcher, error) {
	f, err := f.Normalize()
	if err != nil {
		return nil, err
	}
	m := &Matcher{healthChecks: f.HealthChecks, bots: f.Bots, localhost: f.Localhost}
	for _, p := range f.Paths {
		m.paths = append(m.paths, Glob(p))
	}
	for _, s := range f.IPs {
		if strings.Contains(s, "/") {
			m.prefixes = append(m.prefixes, netip.MustParsePrefix(s))
		} else {
			a := netip.MustParseAddr(s)
			m.prefixes = append(m.prefixes, netip.PrefixFrom(a, a.BitLen()))
		}
	}
	return m, nil
}

// Empty reports whether m drops nothing.
func (m *Matcher) Empty() bool {
	return m == nil || (!m.healthChecks && !m.bots && !m.localhost && len(m.paths) == 0 && len(m.prefixes) == 0)
}

// Glob compiles a path pattern: "*" matches within one segment, "**" across
// segments, everything else literally. The whole path must match.
func Glob(pattern string) *regexp.Regexp {
	var b strings.Builder
	b.WriteString("^")
	for i := 0; i < len(pattern); i++ {
		switch {
		case strings.HasPrefix(pattern[i:], "**"):
			b.WriteString(".*")
			i++
		case pattern[i] == '*':
			b.WriteString("[^/]*")
		default:
			b.WriteString(regexp.QuoteMeta(pattern[i : i+1]))
		}
	}
	b.WriteString("$")
	return regexp.MustCompile(b.String())
}

// Match returns the reason r is dropped, or "" when it is kept. The filters
// are tried in Reasons order.
func (m *Matcher) Match(r Request) string {
	if m.Empty() {
		return ""
	}
	paths := candidatePaths(r)
	if m.healthChecks {
		for _, p := range paths {
			if IsHealthCheckPath(p) {
				return ReasonHealthCheck
			}
		}
	}
	if m.bots && IsBot(r.UserAgent) {
		return ReasonBot
	}
	addr, addrOK := parseClientIP(r.IP)
	if m.localhost && addrOK && addr.IsLoopback() {
		return ReasonLocalhost
	}
	for _, re := range m.paths {
		for _, p := range paths {
			if re.MatchString(p) {
				return ReasonPath
			}
		}
	}
	if addrOK {
		for _, pre := range m.prefixes {
			if pre.Contains(addr) {
				return ReasonIP
			}
		}
	}
	return ""
}

// candidatePaths are the paths of r without query string or fragment: the
// exact path and the route template, when they differ.
func candidatePaths(r Request) []string {
	out := make([]string, 0, 2)
	for _, p := range []string{r.RawPath, r.Path} {
		p = strings.TrimSpace(p)
		if i := strings.IndexAny(p, "?#"); i >= 0 {
			p = p[:i]
		}
		if p == "" || (len(out) == 1 && out[0] == p) {
			continue
		}
		out = append(out, p)
	}
	return out
}

// IsHealthCheckPath reports whether path (no query string) is one of
// HealthCheckPaths.
func IsHealthCheckPath(path string) bool {
	p := strings.ToLower(path)
	if len(p) > 1 {
		p = strings.TrimSuffix(p, "/")
	}
	for _, h := range HealthCheckPaths {
		if p == h {
			return true
		}
	}
	return false
}

// IsBot reports whether a user agent is a crawler or an uptime monitor.
func IsBot(userAgent string) bool {
	ua := strings.ToLower(userAgent)
	if ua == "" {
		return false
	}
	for _, s := range BotSignatures {
		if strings.Contains(ua, s) {
			return true
		}
	}
	return false
}

// parseClientIP reads an address, with or without a port or IPv6 brackets.
func parseClientIP(s string) (netip.Addr, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return netip.Addr{}, false
	}
	if a, err := netip.ParseAddr(s); err == nil {
		return a.Unmap(), true
	}
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return ap.Addr().Unmap(), true
	}
	if a, err := netip.ParseAddr(strings.Trim(s, "[]")); err == nil {
		return a.Unmap(), true
	}
	return netip.Addr{}, false
}
