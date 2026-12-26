package extlinks

import (
	"errors"
	"testing"
)

func TestParse(t *testing.T) {
	tests := []struct {
		name, raw    string
		provider, id string
		wantURL      string
	}{
		{"github issue", "https://github.com/acme/shop/issues/42", ProviderGitHub, "acme/shop#42", "https://github.com/acme/shop/issues/42"},
		{"github pull request", "https://github.com/acme/shop/pull/7", ProviderGitHub, "acme/shop#7", "https://github.com/acme/shop/pull/7"},
		{"github www host and trailing parts", "https://www.github.com/acme/shop/issues/42#issuecomment-9", ProviderGitHub, "acme/shop#42", "https://www.github.com/acme/shop/issues/42#issuecomment-9"},
		{"github repository page is generic", "https://github.com/acme/shop", ProviderGeneric, "", "https://github.com/acme/shop"},
		{"github issue list is generic", "https://github.com/acme/shop/issues", ProviderGeneric, "", "https://github.com/acme/shop/issues"},
		{"other host is generic", "https://gitlab.com/acme/shop/issues/42", ProviderGeneric, "", "https://gitlab.com/acme/shop/issues/42"},
		{"host that only contains github", "https://notgithub.com/acme/shop/issues/42", ProviderGeneric, "", "https://notgithub.com/acme/shop/issues/42"},
		{"plain http", "http://tracker.example.com/T-1", ProviderGeneric, "", "http://tracker.example.com/T-1"},
		{"surrounding space", "  https://example.com/a  ", ProviderGeneric, "", "https://example.com/a"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Parse(tc.raw)
			if err != nil {
				t.Fatal(err)
			}
			if got.Provider != tc.provider || got.ExternalID != tc.id || got.URL != tc.wantURL {
				t.Fatalf("Parse(%q) = %+v, want provider %q id %q url %q", tc.raw, got, tc.provider, tc.id, tc.wantURL)
			}
		})
	}
}

func TestParseRefuses(t *testing.T) {
	for _, raw := range []string{
		"", "   ", "github.com/acme/shop/issues/1", "not a url", "ftp://example.com/x", "javascript:alert(1)",
		"file:///etc/passwd", "https://", "http:///path", "mailto:a@example.com", "https://exa mple.com/",
	} {
		if _, err := Parse(raw); !errors.Is(err, ErrInvalidURL) {
			t.Errorf("Parse(%q) error = %v, want ErrInvalidURL", raw, err)
		}
	}
}
