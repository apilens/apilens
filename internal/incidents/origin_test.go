package incidents

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDecideOrigin(t *testing.T) {
	a, b, c := originRef{App: uuid.MustParse("00000000-0000-0000-0000-00000000000a")}, originRef{App: uuid.MustParse("00000000-0000-0000-0000-00000000000b")}, originRef{App: uuid.MustParse("00000000-0000-0000-0000-00000000000c")}
	own := originRef{App: uuid.MustParse("00000000-0000-0000-0000-0000000000ff")}
	for _, tc := range []struct {
		name   string
		counts map[originRef]int
		found  bool
		lead   originRef
	}{
		{"no traces is not known, led by the own app", nil, false, own},
		{"a majority", map[originRef]int{a: 5, b: 3, c: 2}, true, a},
		{"exactly half and ahead", map[originRef]int{a: 2, b: 1, c: 1}, true, a},
		{"an even split between two", map[originRef]int{a: 5, b: 5}, false, a},
		{"a plurality under half", map[originRef]int{a: 4, b: 3, c: 3}, false, a},
		{"one place only", map[originRef]int{b: 1}, true, b},
	} {
		v := decideOrigin(tc.counts, own)
		if v.Found != tc.found || v.Ranked[0].Ref != tc.lead {
			t.Errorf("%s: found = %v, lead = %v; want %v, %v", tc.name, v.Found, v.Ranked[0].Ref, tc.found, tc.lead)
		}
	}
}

func TestTraceGraphOrigin(t *testing.T) {
	gw, chatty, pay := uuid.New(), uuid.New(), uuid.New()
	g := traceGraph{
		children: map[string][]walkSpan{
			"g":  {{ID: "go", Parent: "g", App: gw, Kind: "http", Status: "error", StatusCode: 502}},
			"go": {{ID: "c", Parent: "go", App: chatty, Kind: "server"}},
			"c":  {{ID: "co", Parent: "c", App: chatty, Kind: "http", Status: "error", StatusCode: 500}},
			"co": {{ID: "p", Parent: "co", App: pay, Kind: "server"}},
		},
		requests: map[string]walkRequest{
			"g": {Span: "g", App: gw, Status: 503}, "c": {Span: "c", App: chatty, Status: 502}, "p": {Span: "p", App: pay, Status: 500},
		},
	}
	got, depth := g.origin(g.requests["g"], appFailures{}, 0)
	if got.App != pay || depth != 2 {
		t.Fatalf("origin = %v at %d, want payments at depth 2", got, depth)
	}
	g.requests["p"] = walkRequest{Span: "p", App: pay, Status: 412, Fingerprint: "aa"}
	if got, _ := g.origin(g.requests["g"], appFailures{}, 0); got.App != chatty {
		t.Fatalf("a plain 412 does not fail the callee: origin = %v, want chatty", got)
	}
	if got, _ := g.origin(g.requests["g"], appFailures{pay: {"aa": true}}, 0); got.App != pay {
		t.Fatalf("a server-caused 412 fails the callee: origin = %v, want payments", got)
	}
}

func TestNormalizeHost(t *testing.T) {
	for in, want := range map[string]string{
		"https://API.Stripe.com:443/v1/charges": "api.stripe.com",
		"http://api.stripe.com:80/x":            "api.stripe.com",
		"api.stripe.com":                        "api.stripe.com",
		"API.Stripe.com:443":                    "api.stripe.com",
		"https://api.stripe.com./v1":            "api.stripe.com",
		"https://api.stripe.com:8443/v1":        "api.stripe.com:8443",
		"http://api.stripe.com:443/v1":          "api.stripe.com:443",
		"https://user:pw@Pay.Example.com/x?q=1": "pay.example.com",
		"":                                      "",
		"/relative/path":                        "",
	} {
		if got := normalizeHost(in); got != want {
			t.Errorf("normalizeHost(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestDependencyFailure(t *testing.T) {
	for _, tc := range []struct {
		name string
		span walkSpan
		want bool
	}{
		{"a 503", walkSpan{Status: "error", StatusCode: 503}, true},
		{"a timeout has no status", walkSpan{Status: "error"}, true},
		{"a 400 is the caller's", walkSpan{Status: "error", StatusCode: 400}, false},
		{"a 200", walkSpan{Status: "ok", StatusCode: 200}, false},
	} {
		if got := tc.span.dependencyFailed(); got != tc.want {
			t.Errorf("%s: dependencyFailed = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestOriginScopeReadsTheFailuresThatOpenedAYoungIncident(t *testing.T) {
	start := time.Date(2026, 12, 19, 13, 46, 0, 0, time.UTC)
	young := originScope(Scope{From: start, To: start.Add(30 * time.Second)})
	if want := start.Add(30*time.Second - OriginLookback); !young.From.Equal(want) {
		t.Errorf("young Incident: walk from %v, want %v", young.From, want)
	}
	old := originScope(Scope{From: start, To: start.Add(time.Hour)})
	if !old.From.Equal(start) {
		t.Errorf("older Incident: walk from %v, want its start %v", old.From, start)
	}
}
