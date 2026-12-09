package apikeys

import (
	"errors"
	"slices"
	"testing"
)

func TestNormalizeOrigins(t *testing.T) {
	got, err := NormalizeOrigins([]string{" HTTPS://App.Example.com:443 ", "http://localhost:3000", "https://*.example.com", "https://app.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"http://localhost:3000", "https://*.example.com", "https://app.example.com"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for _, bad := range [][]string{
		nil,
		{},
		{"app.example.com"},
		{"ftp://example.com"},
		{"https://example.com/path"},
		{"https://example.com?x=1"},
		{"https://user@example.com"},
		{"https://*.com"},
		{"https://*"},
		{"https://a.*.example.com"},
		{"https://*.127.0.0.1x:bad"},
		{"*"},
		{"null"},
		make([]string, MaxKeyOrigins+1),
	} {
		if _, err := NormalizeOrigins(bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("NormalizeOrigins(%q) = %v, want ErrInvalid", bad, err)
		}
	}
}

func TestOriginAllowed(t *testing.T) {
	allowed, err := NormalizeOrigins([]string{"https://app.example.com", "https://*.shop.example", "http://localhost:3000", "https://*.dev.example:8443"})
	if err != nil {
		t.Fatal(err)
	}
	for origin, want := range map[string]bool{
		"https://app.example.com":        true,
		"https://APP.example.com:443":    true,
		"http://app.example.com":         false,
		"https://app.example.com:8443":   false,
		"https://evil-app.example.com":   false,
		"https://a.shop.example":         true,
		"https://a.b.shop.example":       true,
		"https://shop.example":           false,
		"https://evilshop.example":       false,
		"http://a.shop.example":          false,
		"https://a.shop.example:444":     false,
		"https://a.shop.example.evil.io": false,
		"http://localhost:3000":          true,
		"http://localhost:3001":          false,
		"https://x.dev.example:8443":     true,
		"https://x.dev.example":          false,
		"https://*.shop.example":         false,
		"null":                           false,
		"":                               false,
	} {
		if got := OriginAllowed(allowed, origin); got != want {
			t.Errorf("OriginAllowed(%q) = %v, want %v", origin, got, want)
		}
	}
}
