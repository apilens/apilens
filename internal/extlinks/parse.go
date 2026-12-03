// Package extlinks keeps the links people paste onto an Incident or an Issue:
// a GitHub issue or pull request, or any other http(s) URL. Only the
// provider, external id, URL and title are filled in v1; the remote state and
// sync columns exist so automatic GitHub sync can arrive without a schema
// change.
package extlinks

import (
	"errors"
	"net/url"
	"regexp"
	"strings"
)

// The providers a link can have.
const (
	ProviderGitHub  = "github"
	ProviderGeneric = "generic"
)

// ErrInvalidURL is returned for a URL that is not an absolute http or https URL.
var ErrInvalidURL = errors.New("extlinks: not an http or https URL")

// maxURL is the longest URL kept.
const maxURL = 2048

// Parsed is a URL with the provider and external id read from it.
type Parsed struct {
	Provider   string
	ExternalID string
	URL        string
}

var githubItem = regexp.MustCompile(`^/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/(?:issues|pull)/([0-9]+)/?$`)

// Parse validates raw and recognises a GitHub issue or pull request, whose
// external id is "owner/repo#number". Any other http(s) URL is generic.
func Parse(raw string) (Parsed, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > maxURL {
		return Parsed{}, ErrInvalidURL
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return Parsed{}, ErrInvalidURL
	}
	out := Parsed{Provider: ProviderGeneric, URL: raw}
	host := strings.ToLower(u.Hostname())
	if host == "github.com" || host == "www.github.com" {
		if m := githubItem.FindStringSubmatch(u.Path); m != nil {
			out.Provider, out.ExternalID = ProviderGitHub, m[1]+"/"+m[2]+"#"+m[3]
		}
	}
	return out, nil
}
