package identity

import (
	"bytes"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/safehttp"
)

func newDiscoverySSO(t *testing.T, uiURL string) *SSO {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	return NewSSO(config.IdentityConfig{Issuer: ssoTestIssuer, PublicUIURL: uiURL}, newMemStates(), SSODeps{}, nil, logger)
}

// countHits counts the requests h serves.
func countHits(h http.Handler, n *atomic.Int32) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		h.ServeHTTP(w, r)
	})
}

func TestSSODiscoveryRefusesNonPublicAddresses(t *testing.T) {
	idp := newFakeIdP(t)
	var hits atomic.Int32
	idp.srv.Config.Handler = countHits(idp.srv.Config.Handler, &hits)

	// A public UI: the issuer on loopback is refused at dial time.
	s := newDiscoverySSO(t, testUIURL)
	if _, err := s.discover(t.Context(), idp.srv.URL); !errors.Is(err, safehttp.ErrBlockedAddress) {
		t.Fatalf("discover = %v, want ErrBlockedAddress", err)
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("guarded discovery reached the provider %d times", n)
	}

	// On a developer's machine loopback issuers work.
	dev := newDiscoverySSO(t, "http://localhost:3000")
	if _, err := dev.discover(t.Context(), idp.srv.URL); err != nil {
		t.Fatalf("local discover: %v", err)
	}
}

func TestSSODiscoveryFollowsNoRedirect(t *testing.T) {
	// The redirect target serves a document that would be accepted.
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			http.Redirect(w, r, "/elsewhere", http.StatusFound)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"issuer": srv.URL, "authorization_endpoint": srv.URL + "/authorize", "token_endpoint": srv.URL + "/token", "jwks_uri": srv.URL + "/certs",
		})
	}))
	t.Cleanup(srv.Close)

	s := newDiscoverySSO(t, "http://localhost:3000")
	if _, err := s.discover(t.Context(), srv.URL); err == nil {
		t.Fatal("discovery followed a redirect")
	}
}
