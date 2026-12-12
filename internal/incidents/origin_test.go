package incidents

import (
	"testing"

	"github.com/google/uuid"
)

func TestDecideOrigin(t *testing.T) {
	a, b, c := originRef{uuid.MustParse("00000000-0000-0000-0000-00000000000a")}, originRef{uuid.MustParse("00000000-0000-0000-0000-00000000000b")}, originRef{uuid.MustParse("00000000-0000-0000-0000-00000000000c")}
	own := originRef{uuid.MustParse("00000000-0000-0000-0000-0000000000ff")}
	for _, tc := range []struct {
		name   string
		counts map[originRef]int
		found  bool
		lead   originRef
	}{
		{"no traces is the own app", nil, true, own},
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
