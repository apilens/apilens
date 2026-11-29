package identity

import (
	"crypto/rand"
	"encoding/base64"
	"net/url"
	"strings"
	"time"
)

// Plumbing shared by every sign-in that happens by redirecting the browser to
// an identity provider and back. Organization SSO (sso.go) is the only such
// flow now that Google and GitHub are gone; the `OAuth*` names stay because
// they are the wire shape SSO's own endpoints already answer with.

// maxNextLen bounds the post-sign-in path carried through the flow.
const maxNextLen = 2048

// discoveryTimeout bounds one OIDC discovery request.
const discoveryTimeout = 10 * time.Second

// providerTimeout bounds each call to a provider (token exchange, JWKS).
const providerTimeout = 10 * time.Second

// CodeOAuthDenied is the `?error=` the callback sends the browser back to the
// sign-in page with when the user declined consent at the provider (or the
// provider refused the request). It is a redirect-only code, never the code
// of a problem response.
const CodeOAuthDenied = "oauth_denied"

// OAuthStartOutput redirects the browser to the provider.
type OAuthStartOutput struct {
	Status   int
	Location string `header:"Location" doc:"The provider's authorization URL."`
}

// OAuthCallbackOutput redirects the browser to the UI.
type OAuthCallbackOutput struct {
	Status       int
	Location     string `header:"Location" doc:"{public_ui_url}/auth/callback?code=… on success, {public_ui_url}/sign-in?error=<code> on failure."`
	CacheControl string `header:"Cache-Control"`
	Referrer     string `header:"Referrer-Policy"`
}

// callbackFailure is a sign-in that ends on the sign-in page with code.
type callbackFailure struct {
	code   string
	reason string
	err    error
	// intent is the flow's intent, once its state is known.
	intent string
}

func (f *callbackFailure) Error() string {
	if f.err != nil {
		return f.reason + ": " + f.err.Error()
	}
	return f.reason
}

func failure(code ErrCode, reason string, err error) *callbackFailure {
	return &callbackFailure{code: string(code), reason: reason, err: err}
}

// randomToken returns 32 random bytes, base64url-encoded (256 bits).
func randomToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// SafeNext validates a post-sign-in redirect target. Only a same-origin
// relative path is accepted: it must start with a single "/" and carry no
// scheme, host, backslash or control character, so it can never send the
// user to another origin ("//evil.com", "/\evil.com", "https://evil.com").
// An empty value means "/".
func SafeNext(next string) (string, bool) {
	if next == "" {
		return "/", true
	}
	if len(next) > maxNextLen || !strings.HasPrefix(next, "/") || strings.HasPrefix(next, "//") {
		return "", false
	}
	for _, r := range next {
		if r < 0x20 || r == 0x7f || r == '\\' {
			return "", false
		}
	}
	u, err := url.Parse(next)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || u.Opaque != "" {
		return "", false
	}
	return next, true
}
