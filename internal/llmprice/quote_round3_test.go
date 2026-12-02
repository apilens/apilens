package llmprice

import "testing"

// Review round 3 of P9 (items 1, 3, 4).

// o3-test lists $2 input and $8 output, and no reasoning or audio rate of its own;
// its batch sheet lists input and output only (no cache read).
const o3Catalog = `{"models":[{"provider":"openai","model":"o3-test","operation":"chat",
  "rates":{"":{"input":2,"cache_read":0.5,"output":8},"batch":{"input":1,"output":4}}}]}`

func TestOwnPriceUnsetBucketsFallBackToTheOverride(t *testing.T) {
	cat, err := Parse([]byte(o3Catalog))
	if err != nil {
		t.Fatal(err)
	}
	p := &Pricer{Catalog: cat, Overrides: []Override{{Provider: "openai", Model: "o3-test", Kind: KindPrice, Rates: Rates{Input: f64(1), Output: f64(4)}}}}
	// Reasoning bills as output: the override's $4, not the list's $8.
	q := p.Quote(Call{Provider: "openai", ResponseModel: "o3-test", Usage: Usage{Output: 1_000_000, Reasoning: 1_000_000}})
	if !q.OK || q.NUSD != 8e9 || q.Approximate {
		t.Fatalf("o3 own price with reasoning = %+v, want $8 exact", q)
	}
	// Audio out bills as output too.
	q = p.Quote(Call{Provider: "openai", ResponseModel: "o3-test", Usage: Usage{AudioOut: 1_000_000}})
	if !q.OK || q.NUSD != 4e9 {
		t.Fatalf("audio out = %+v, want the override's $4 output", q)
	}
	// The list prices cache reads explicitly on the standard sheet: they keep it.
	q = p.Quote(Call{Provider: "openai", ResponseModel: "o3-test", Usage: Usage{CacheRead: 1_000_000}})
	if !q.OK || q.NUSD != 500_000_000 {
		t.Fatalf("standard cache read = %+v, want the list $0.50", q)
	}
	// The batch sheet lists no cache read: it bills as the (overridden) input.
	q = p.Quote(Call{Provider: "openai", ResponseModel: "o3-test", ServiceTier: "batch", Usage: Usage{CacheRead: 1_000_000}})
	if !q.OK || q.NUSD != 1e9 {
		t.Fatalf("batch cache read = %+v, want the override's $1 input", q)
	}
}

func TestLookupUsesTheAnsweringModelOnly(t *testing.T) {
	cat, err := Parse([]byte(`{"models":[
	 {"provider":"openai","model":"gpt-x","operation":"chat","rates":{"":{"input":10}}},
	 {"provider":"openai","model":"gpt-y","operation":"chat","rates":{"":{"input":1}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	p := &Pricer{Catalog: cat}
	// Asked for gpt-x, answered by a snapshot of gpt-y the catalog lacks: gpt-y's price, as a rollup (which keeps only the answer) prices it.
	withRequest := p.Quote(Call{Provider: "openai", RequestModel: "gpt-x", ResponseModel: "gpt-y-2099-01-01", Usage: Usage{Input: 1_000_000}})
	answerOnly := p.Quote(Call{Provider: "openai", ResponseModel: "gpt-y-2099-01-01", Usage: Usage{Input: 1_000_000}})
	if withRequest != answerOnly || withRequest.NUSD != 1e9 || withRequest.Source != SourceCatalog {
		t.Fatalf("per call %+v, per group %+v, want both gpt-y's $1 list price", withRequest, answerOnly)
	}
}

func TestProviderAnswered(t *testing.T) {
	for errType, want := range map[string]bool{
		"rate_limit_error": true, "server_error": true, "http_502": true, "requests": true, "stream_error": true, "overloaded_error": true,
		"APITimeoutError": false, "ReadTimeout": false, "AbortError": false, "Error": false, "SocketTimeoutException": false, "": false,
	} {
		if got := ProviderAnswered(errType); got != want {
			t.Errorf("ProviderAnswered(%q) = %v, want %v", errType, got, want)
		}
	}
}
