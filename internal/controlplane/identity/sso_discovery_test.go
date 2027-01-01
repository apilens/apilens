package identity

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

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

func TestSSODiscoveryDoesNotSerializeIssuers(t *testing.T) {
	// slow accepts discovery requests and answers none until released.
	release := make(chan struct{})
	var slowHits atomic.Int32
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slowHits.Add(1)
		select {
		case <-release:
		case <-r.Context().Done():
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(slow.Close)
	idp := newFakeIdP(t)

	s := newDiscoverySSO(t, "http://localhost:3000")
	const waiters = 5
	done := make(chan error, waiters)
	for range waiters {
		go func() {
			_, err := s.discover(t.Context(), slow.URL)
			done <- err
		}()
	}
	// Another organization's sign-in is not held up by the hanging provider.
	finished := make(chan error, 1)
	go func() {
		_, err := s.discover(t.Context(), idp.srv.URL)
		finished <- err
	}()
	select {
	case err := <-finished:
		if err != nil {
			t.Fatalf("other issuer: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("discovery of another issuer waited for the hanging one")
	}

	// A waiter whose request ends stops waiting.
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.discover(ctx, slow.URL); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled waiter: %v", err)
	}

	// Let every waiter join the fetch in progress before it is answered.
	for slowHits.Load() == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	close(release)
	for range waiters {
		if err := <-done; err == nil {
			t.Fatal("discovery of the hanging issuer succeeded")
		}
	}
	// The concurrent starts shared one fetch.
	if n := slowHits.Load(); n != 1 {
		t.Fatalf("hanging issuer fetched %d times, want 1", n)
	}
}

func TestSSODiscoveryRemembersFailures(t *testing.T) {
	var hits atomic.Int32
	var healthy atomic.Bool
	idp := newFakeIdP(t)
	good := idp.srv.Config.Handler
	idp.srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if !healthy.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		good.ServeHTTP(w, r)
	})

	now := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	s := newDiscoverySSO(t, "http://localhost:3000")
	s.now = func() time.Time { return now }

	if _, err := s.discover(t.Context(), idp.srv.URL); err == nil {
		t.Fatal("discovery of a failing provider succeeded")
	}
	healthy.Store(true)
	// Within the retry interval the failure is answered from memory.
	now = now.Add(ssoDiscoveryRetry - time.Second)
	if _, err := s.discover(t.Context(), idp.srv.URL); err == nil {
		t.Fatal("remembered failure not answered")
	}
	if n := hits.Load(); n != 1 {
		t.Fatalf("provider asked %d times within the retry interval, want 1", n)
	}
	// After it the provider is asked again, and success is cached.
	now = now.Add(2 * time.Second)
	for range 2 {
		if _, err := s.discover(t.Context(), idp.srv.URL); err != nil {
			t.Fatalf("discovery after the retry interval: %v", err)
		}
	}
	if n := hits.Load(); n != 2 {
		t.Fatalf("provider asked %d times, want 2", n)
	}
}
