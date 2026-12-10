package orgs

import (
	"slices"
	"strings"
	"testing"
)

func TestReservedSlugsAreValid(t *testing.T) {
	for _, s := range []string{"apilens", "admin", "api", "www", "app", "docs", "status", "slug-available"} {
		if !Reserved(s) {
			t.Errorf("%q is not reserved", s)
		}
	}
	for _, s := range reserved {
		if !ValidSlug(s) {
			t.Errorf("reserved %q does not match the slug pattern", s)
		}
	}
	if Reserved("acme") {
		t.Error("acme is reserved")
	}
}

func TestValidSlug(t *testing.T) {
	for _, s := range []string{"a", "acme", "acme-2", "0x", strings.Repeat("a", 63)} {
		if !ValidSlug(s) {
			t.Errorf("%q should be valid", s)
		}
	}
	for _, s := range []string{"", "-acme", "Acme", "acme_co", "ac me", strings.Repeat("a", 64)} {
		if ValidSlug(s) {
			t.Errorf("%q should be invalid", s)
		}
	}
}

func TestCandidatesAreValid(t *testing.T) {
	for _, slug := range []string{"acme", strings.Repeat("a", 63), strings.Repeat("a", 60) + "---", "a-"} {
		cands := append(worded(slug, orgWords), randomized(slug)...)
		for _, c := range cands {
			if !ValidSlug(c) || strings.Contains(c, "--") {
				t.Errorf("%q: candidate %q is not a valid slug", slug, c)
			}
		}
	}
	if got := worded("acme", orgWords); got[0] != "acme-hq" || len(got) != len(orgWords) {
		t.Fatalf("worded = %v", got)
	}
	if got := worded("acme-hq", orgWords); slices.Contains(got, "acme-hq-hq") || got[0] != "acme-hq-team" {
		t.Fatalf("worded repeats the ending: %v", got)
	}
}

func TestPersonalCandidates(t *testing.T) {
	for _, tc := range []struct {
		slug, domain, first string
		want                []string
	}{
		{"taken", "acme.dev", "ada", []string{"acme", "taken-ada"}},
		{"acme", "acme.dev", "ada", []string{"acme-ada"}},
		{"acme-ada", "", "ada", nil},
		{"taken", "", "", nil},
		{"taken", "my-co.io", "", []string{"myco"}},
	} {
		if got := personalCandidates(tc.slug, tc.domain, tc.first); !slices.Equal(got, tc.want) {
			t.Errorf("personalCandidates(%q, %q, %q) = %v, want %v", tc.slug, tc.domain, tc.first, got, tc.want)
		}
	}
	if got := slugWord("Zoë"); got != "zo" {
		t.Errorf("slugWord = %q", got)
	}
}
