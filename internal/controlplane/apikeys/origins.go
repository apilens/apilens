package apikeys

import (
	"net/url"
	"slices"
	"strings"
)

// Browser keys (ADR 0019): a key with the rum scope is public, limited to
// one app and to the origins it lists.

// MaxKeyOrigins bounds the origins of a browser key.
const MaxKeyOrigins = 20

// maxOriginLen bounds one origin.
const maxOriginLen = 255

// IsBrowser reports whether scopes are those of a browser key.
func IsBrowser(scopes []string) bool { return slices.Contains(scopes, ScopeRUM) }

// NormalizeOrigins validates the origins of a browser key and returns them
// lower-cased, without default ports, deduplicated and sorted. An origin is
// "scheme://host[:port]" with scheme http or https; the host may start with
// "*." to match every sub-domain. At least one origin is required.
func NormalizeOrigins(in []string) ([]string, error) {
	if len(in) == 0 || len(in) > MaxKeyOrigins {
		return nil, ErrInvalid
	}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		o, ok := normalizeOrigin(raw, true)
		if !ok {
			return nil, ErrInvalid
		}
		if !slices.Contains(out, o) {
			out = append(out, o)
		}
	}
	slices.Sort(out)
	return out, nil
}

// OriginAllowed reports whether origin, the Origin header of a request,
// matches one of allowed (as NormalizeOrigins returns them). A wildcard
// "https://*.example.com" matches any sub-domain of example.com on that
// scheme and port, and not example.com itself.
func OriginAllowed(allowed []string, origin string) bool {
	o, ok := normalizeOrigin(origin, false)
	if !ok {
		return false
	}
	for _, a := range allowed {
		if a == o {
			return true
		}
		scheme, rest, found := strings.Cut(a, "://*.")
		if !found {
			continue
		}
		oScheme, oRest, _ := strings.Cut(o, "://")
		if oScheme != scheme {
			continue
		}
		host, port := splitPort(rest)
		oHost, oPort := splitPort(oRest)
		if oPort == port && strings.HasSuffix(oHost, "."+host) && len(oHost) > len(host)+1 {
			return true
		}
	}
	return false
}

// splitPort splits "host[:port]" of a normalised origin.
func splitPort(hostport string) (host, port string) {
	if strings.HasPrefix(hostport, "[") { // IPv6 literal
		if i := strings.LastIndex(hostport, "]:"); i >= 0 {
			return hostport[:i+1], hostport[i+2:]
		}
		return hostport, ""
	}
	if i := strings.LastIndexByte(hostport, ':'); i >= 0 {
		return hostport[:i], hostport[i+1:]
	}
	return hostport, ""
}

// normalizeOrigin returns raw as "scheme://host[:port]", lower-cased and
// without the scheme's default port. wildcard allows a leading "*." label.
func normalizeOrigin(raw string, wildcard bool) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > maxOriginLen {
		return "", false
	}
	star := false
	if scheme, rest, found := strings.Cut(raw, "://*."); found {
		if !wildcard {
			return "", false
		}
		star, raw = true, scheme+"://"+rest
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	if host == "" || strings.ContainsAny(host, "*") {
		return "", false
	}
	if star && (!strings.Contains(host, ".") || strings.Contains(host, ":")) {
		// "https://*.com" would match every site of a TLD, and a wildcard
		// over an IP address means nothing.
		return "", false
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if star {
		host = "*." + host
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		host += ":" + port
	}
	return scheme + "://" + host, true
}
