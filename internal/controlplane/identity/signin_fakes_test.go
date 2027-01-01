package identity

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/url"
	"sync"
	"testing"
	"time"
)

// Fakes shared by the SSO sign-in tests: the handoff store the callback hands a
// one-time code to, and the UI origin those redirects are checked against.
type memHandoff struct {
	mu   sync.Mutex
	m    map[string]HandoffEntry
	ttls []time.Duration
	n    int
	err  error
}

func (h *memHandoff) Issue(_ context.Context, res HandoffEntry, ttl time.Duration) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.err != nil {
		return "", h.err
	}
	h.n++
	code := fmt.Sprintf("handoff-%d", h.n)
	h.m[code] = res
	h.ttls = append(h.ttls, ttl)
	return code, nil
}

func (h *memHandoff) Take(_ context.Context, code string) (HandoffEntry, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	res, ok := h.m[code]
	if !ok {
		return HandoffEntry{}, ErrHandoffNotFound
	}
	delete(h.m, code)
	return res, nil
}

const testUIURL = "https://app.example.com"

// testNonce is the browser nonce the sign-in tests start with (the UI's
// /auth/start cookie); testBinding is what the start endpoints are given.
var (
	testNonce   = base64.RawURLEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
	testBinding = BrowserBinding(testNonce)
)

func wantSignInError(t *testing.T, loc *url.URL, code string) {
	t.Helper()
	if got := loc.Scheme + "://" + loc.Host + loc.Path; got != testUIURL+"/sign-in" || loc.Query().Get("error") != code || len(loc.Query()) != 1 {
		t.Fatalf("redirect = %s, want /sign-in?error=%s", loc, code)
	}
}
