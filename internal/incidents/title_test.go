package incidents

import (
	"strings"
	"testing"
)

func TestReference(t *testing.T) {
	if got := Reference(42); got != "INC-42" {
		t.Errorf("Reference(42) = %q", got)
	}
}

func TestTitle(t *testing.T) {
	cases := []struct{ rule, app, env, want string }{
		{"Checkout 5xx", "storefront", "production", "Checkout 5xx on storefront · production"},
		{"  Slow  ", "api", "staging", "Slow on api · staging"},
	}
	for _, c := range cases {
		if got := Title(c.rule, c.app, c.env); got != c.want {
			t.Errorf("Title(%q, %q, %q) = %q, want %q", c.rule, c.app, c.env, got, c.want)
		}
	}
	long := Title(strings.Repeat("x", 300), "api", "production")
	if n := len([]rune(long)); n != maxTitle {
		t.Errorf("long title has %d runes, want %d", n, maxTitle)
	}
}
