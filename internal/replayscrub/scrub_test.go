package replayscrub

import (
	"encoding/json"
	"strings"
	"testing"
)

// The secrets are put together at run time so that no scanner mistakes the
// test file for a leak.
var (
	testJWT    = "eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0" + "." + "dozjgNryP4J3jVmNHl0w5N"
	testAWSKey = "AKIA" + "IOSFODNN7" + "EXAMPLE"
	testBearer = "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc"
)

func stars(n int) string { return strings.Repeat("*", n) }

func scrub(t *testing.T, s *Scrubber, in string) (string, Hits) {
	t.Helper()
	b := []byte(in)
	hits := s.Scrub(b)
	if len(b) != len(in) {
		t.Fatalf("length changed: %d -> %d", len(in), len(b))
	}
	if !json.Valid(b) {
		t.Fatalf("not JSON after scrub: %s", b)
	}
	return string(b), hits
}

func mustNew(t *testing.T, patterns ...string) *Scrubber {
	t.Helper()
	s, err := New(patterns)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestScrubBuiltInRules(t *testing.T) {
	s := mustNew(t)
	cases := []struct{ name, in, want, rule string }{
		{"card, no separators", `["pay with 4111111111111111 now"]`, `["pay with ` + stars(16) + ` now"]`, RuleCard},
		{"card, spaces", `["4111 1111 1111 1111"]`, `["` + stars(19) + `"]`, RuleCard},
		{"card, dashes", `["card: 5500-0000-0000-0004."]`, `["card: ` + stars(19) + `."]`, RuleCard},
		{"amex grouping", `["3782 822463 10005"]`, `["` + stars(17) + `"]`, RuleCard},
		{"card in a nested body", `[{"data":{"payload":{"request":{"body":"{\"pan\":\"4242424242424242\"}"}}}}]`, `[{"data":{"payload":{"request":{"body":"{\"pan\":\"` + stars(16) + `\"}"}}}}]`, RuleCard},
		{"jwt", `["token=` + testJWT + `;"]`, `["token=` + stars(len(testJWT)) + `;"]`, RuleJWT},
		{"bearer keeps the word", `["Authorization: Bearer ` + testBearer + `"]`, `["Authorization: Bearer ` + stars(len(testBearer)) + `"]`, RuleBearer},
		{"bearer, lower case", `["bearer   ` + testBearer + `"]`, `["bearer   ` + stars(len(testBearer)) + `"]`, RuleBearer},
		{"aws key id", `["key ` + testAWSKey + ` leaked"]`, `["key ` + stars(20) + ` leaked"]`, RuleAWSKey},
	}
	for _, c := range cases {
		got, hits := scrub(t, s, c.in)
		if got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, got, c.want)
		}
		if len(hits) != 1 || hits[c.rule] != 1 {
			t.Errorf("%s: hits = %v, want one %s", c.name, hits, c.rule)
		}
	}
}

func TestScrubLeavesOrdinaryContentAlone(t *testing.T) {
	s := mustNew(t)
	for _, in := range []string{
		// A number, not a string: never touched, even when it is a valid card number.
		`[{"type":3,"timestamp":4111111111111111,"data":{"id":4242424242424242}}]`,
		// Digits that fail the Luhn check, or are part of a longer number.
		`["order 4111111111111112"]`,
		`["id 41111111111111110000000"]`,
		`["0.4111111111111111"]`,
		`["4111111111111111.25"]`,
		// SVG path data: groups of digits that are not grouped like a card.
		`["M10 20 30 40 50 60 70 80 90 10 20 30 40"]`,
		`["4111 1111 1111 1111 1111 1111"]`,
		// A card number does not start with 1, 7, 8 or 9.
		`["1796800342826000"]`,
		// Words that only look like the start of a rule.
		`["the bearer of this letter is welcome"]`,
		`["eyJ is how a JWT starts, AKIA how a key id does"]`,
		`["short"]`,
		// What the browser already masked.
		`["**** **** **** ****"]`,
	} {
		got, hits := scrub(t, s, in)
		if got != in || hits != nil {
			t.Errorf("changed %s\n     to %s (%v)", in, got, hits)
		}
	}
}

func TestScrubKeepsEscapesAndStructure(t *testing.T) {
	s := mustNew(t, `secret-[a-z\\]+`, `user_\S{6,}`)
	in := `[{"a\"b":"x secret-ab\\ncd y","k":"user_\u00e9\u00e9\"abc tail","n":[1,2,"4111 1111 1111 1111"]},"plain \" quote and 4111111111111111"]`
	got, hits := scrub(t, s, in)
	want := `[{"a\"b":"x *********\\*** y","k":"*****\u00e9\u00e9\"*** tail","n":[1,2,"` + stars(19) + `"]},"plain \" quote and ` + stars(16) + `"]`
	if got != want {
		t.Fatalf("\n got %s\nwant %s", got, want)
	}
	if hits[RuleCustom] != 2 || hits[RuleCard] != 2 || len(hits) != 2 {
		t.Fatalf("hits = %v", hits)
	}
	// Scrubbing again finds nothing: what is stored is stable.
	again, hits := scrub(t, s, got)
	if again != got || hits != nil {
		t.Fatalf("second pass changed the payload: %s (%v)", again, hits)
	}
}

func TestScrubManyLiterals(t *testing.T) {
	s := mustNew(t)
	var b strings.Builder
	b.WriteString("[")
	for i := 0; i < 2000; i++ {
		b.WriteString(`{"type":3,"data":{"text":"row `)
		b.WriteString("4111-1111-1111-1111")
		b.WriteString(` of the table","tag":"div"}},`)
	}
	b.WriteString(`"end"]`)
	_, hits := scrub(t, s, b.String())
	if hits[RuleCard] != 2000 {
		t.Fatalf("hits = %v, want 2000 cards", hits)
	}
}

func TestCompilePatterns(t *testing.T) {
	if _, err := New([]string{`cust_[0-9]{8}`, `tok-\w+`}); err != nil {
		t.Fatal(err)
	}
	for name, patterns := range map[string][]string{
		"does not compile":   {`cust_[0-9`},
		"matches empty":      {`[0-9]*`},
		"too long":           {strings.Repeat("a", MaxPatternChars+1)},
		"too many":           strings.Split(strings.Repeat("a+ ", MaxPatterns+1), " ")[:MaxPatterns+1],
		"backreference, not": {`(a)\1`},
	} {
		if _, err := New(patterns); err == nil {
			t.Errorf("%s: accepted %q", name, patterns)
		}
	}
}

func BenchmarkScrub(b *testing.B) {
	s, _ := New(nil)
	chunk := `{"type":3,"timestamp":1796800342826,"data":{"source":0,"adds":[{"parentId":12,"node":{"type":2,"tagName":"div","attributes":{"class":"row items-center justify-between"},"childNodes":[],"id":77}},{"parentId":77,"node":{"type":3,"textContent":"************ ***** ** *******","id":78}}]}},`
	payload := []byte("[" + strings.Repeat(chunk, 4000) + `"end"]`)
	b.SetBytes(int64(len(payload)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.Scrub(payload)
	}
}
