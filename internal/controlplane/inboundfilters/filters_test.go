package inboundfilters

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestNormalize(t *testing.T) {
	got, err := Filters{
		HealthChecks: true,
		Paths:        []string{" /internal/* ", "/internal/*", "", "/metrics"},
		IPs:          []string{"10.0.0.1/8", " 192.168.1.7 ", "::ffff:1.2.3.4", "2001:db8::/32", "10.0.0.0/8"},
	}.Normalize()
	if err != nil {
		t.Fatal(err)
	}
	if !got.HealthChecks || got.Bots || got.Localhost {
		t.Errorf("toggles = %+v", got)
	}
	if !slices.Equal(got.Paths, []string{"/internal/*", "/metrics"}) {
		t.Errorf("paths = %q", got.Paths)
	}
	if !slices.Equal(got.IPs, []string{"10.0.0.0/8", "192.168.1.7", "1.2.3.4", "2001:db8::/32"}) {
		t.Errorf("ips = %q", got.IPs)
	}
}

func TestNormalizeRefusals(t *testing.T) {
	many := make([]string, MaxRules+1)
	for i := range many {
		many[i] = "/p" + strings.Repeat("x", i)
	}
	for _, c := range []struct {
		name  string
		f     Filters
		field string
		index int
	}{
		{"relative path", Filters{Paths: []string{"/ok", "internal/*"}}, "paths", 1},
		{"long path", Filters{Paths: []string{"/" + strings.Repeat("a", MaxPathLen)}}, "paths", 0},
		{"query in path", Filters{Paths: []string{"/a?b=1"}}, "paths", 0},
		{"too many paths", Filters{Paths: many}, "paths", MaxRules},
		{"bad ip", Filters{IPs: []string{"10.0.0.1", "10.0.0.300"}}, "ips", 1},
		{"bad cidr", Filters{IPs: []string{"10.0.0.0/33"}}, "ips", 0},
		{"hostname", Filters{IPs: []string{"localhost"}}, "ips", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, err := c.f.Normalize()
			var inv *InvalidRuleError
			if !errors.As(err, &inv) || inv.Field != c.field || inv.Index != c.index {
				t.Fatalf("err = %v, want %s[%d]", err, c.field, c.index)
			}
			if !strings.HasPrefix(inv.Error(), c.field+"[") {
				t.Errorf("message = %q", inv.Error())
			}
		})
	}
}

func TestGlob(t *testing.T) {
	for _, c := range []struct {
		pattern, path string
		want          bool
	}{
		{"/internal/*", "/internal/jobs", true},
		{"/internal/*", "/internal/jobs/7", false},
		{"/internal/*", "/internal", false},
		{"/internal/**", "/internal/jobs/7", true},
		{"/**/debug", "/a/b/debug", true},
		{"/v1/*/admin", "/v1/users/admin", true},
		{"/v1/*/admin", "/v1/admin", false},
		{"/metrics", "/metrics", true},
		{"/metrics", "/metrics/x", false},
		{"/a.b", "/axb", false},
		{"/a+(b)", "/a+(b)", true},
	} {
		if got := Glob(c.pattern).MatchString(c.path); got != c.want {
			t.Errorf("Glob(%q) on %q = %v, want %v", c.pattern, c.path, got, c.want)
		}
	}
}

func TestHealthCheckPaths(t *testing.T) {
	for _, p := range []string{"/health", "/HEALTHZ", "/healthz/", "/health-check", "/ready", "/livez", "/ping", "/status/"} {
		if !IsHealthCheckPath(p) {
			t.Errorf("%q not a health check", p)
		}
	}
	for _, p := range []string{"/api/health", "/healthy", "/health/db", "/", "/statuses", ""} {
		if IsHealthCheckPath(p) {
			t.Errorf("%q is a health check", p)
		}
	}
}

func TestBots(t *testing.T) {
	for _, ua := range []string{
		"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		"Mozilla/5.0 (compatible; bingbot/2.0)",
		"Mozilla/5.0 (compatible; YandexBot/3.0)",
		"Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)",
		"Pingdom.com_bot_version_1.4",
		"StatusCake_Pagespeed_Indev",
		"Better Uptime Bot",
		"Datadog/Synthetics",
		"some-crawler/1.0",
		"AhrefsSpider",
	} {
		if !IsBot(ua) {
			t.Errorf("%q not a bot", ua)
		}
	}
	for _, ua := range []string{
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15",
		"python-requests/2.31", "curl/8.4.0", "",
	} {
		if IsBot(ua) {
			t.Errorf("%q is a bot", ua)
		}
	}
}

func TestMatch(t *testing.T) {
	all := MustCompile(Filters{
		HealthChecks: true, Bots: true, Localhost: true,
		Paths: []string{"/internal/*"}, IPs: []string{"10.0.0.0/8", "203.0.113.9"},
	})
	browser := "Mozilla/5.0 Safari/605.1.15"
	for _, c := range []struct {
		name string
		r    Request
		want string
	}{
		{"kept", Request{Path: "/orders/{id}", RawPath: "/orders/7", UserAgent: browser, IP: "198.51.100.1"}, ""},
		{"health by raw path with query", Request{Path: "/healthz", RawPath: "/healthz?full=1", IP: "198.51.100.1"}, ReasonHealthCheck},
		{"bot", Request{Path: "/orders", UserAgent: "Googlebot/2.1", IP: "198.51.100.1"}, ReasonBot},
		{"health wins over bot", Request{Path: "/ping", UserAgent: "UptimeRobot/2.0"}, ReasonHealthCheck},
		{"localhost v4", Request{Path: "/orders", IP: "127.0.0.53"}, ReasonLocalhost},
		{"localhost v6 with port", Request{Path: "/orders", IP: "[::1]:8080"}, ReasonLocalhost},
		{"localhost mapped", Request{Path: "/orders", IP: "::ffff:127.0.0.1"}, ReasonLocalhost},
		{"path by template", Request{Path: "/internal/{job}", RawPath: "/internal/jobs", IP: "198.51.100.1"}, ReasonPath},
		{"path ignores query", Request{RawPath: "/internal/x?y=1", Path: "/internal/x"}, ReasonPath},
		{"ip in range", Request{Path: "/orders", IP: "10.1.2.3"}, ReasonIP},
		{"exact ip with port", Request{Path: "/orders", IP: "203.0.113.9:4431"}, ReasonIP},
		{"other ip", Request{Path: "/orders", IP: "203.0.113.10"}, ""},
		{"no ip", Request{Path: "/orders"}, ""},
	} {
		if got := all.Match(c.r); got != c.want {
			t.Errorf("%s: Match = %q, want %q", c.name, got, c.want)
		}
	}

	// The defaults: health checks and bots, never localhost.
	if got := Default.Match(Request{Path: "/health"}); got != ReasonHealthCheck {
		t.Errorf("default health = %q", got)
	}
	if got := Default.Match(Request{Path: "/orders", IP: "127.0.0.1"}); got != "" {
		t.Errorf("default localhost = %q", got)
	}
	// Everything off drops nothing.
	off := MustCompile(Filters{})
	if !off.Empty() || off.Match(Request{Path: "/health", UserAgent: "Googlebot"}) != "" {
		t.Error("all off still filters")
	}
	var none *Matcher
	if none.Match(Request{Path: "/health"}) != "" {
		t.Error("nil matcher filters")
	}
	for _, r := range Reasons {
		if !IsReason(r) {
			t.Errorf("IsReason(%q) = false", r)
		}
	}
	if IsReason("invalid") {
		t.Error("IsReason(invalid)")
	}
}
