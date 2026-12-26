package identity

import (
	"context"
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
	m    map[string]SignInResponse
	ttls []time.Duration
	n    int
	err  error
}

func (h *memHandoff) Issue(_ context.Context, res SignInResponse, ttl time.Duration) (string, error) {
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

func (h *memHandoff) Take(_ context.Context, code string) (SignInResponse, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	res, ok := h.m[code]
	if !ok {
		return SignInResponse{}, ErrHandoffNotFound
	}
	delete(h.m, code)
	return res, nil
}

const testUIURL = "https://app.example.com"

func wantSignInError(t *testing.T, loc *url.URL, code string) {
	t.Helper()
	if got := loc.Scheme + "://" + loc.Host + loc.Path; got != testUIURL+"/sign-in" || loc.Query().Get("error") != code || len(loc.Query()) != 1 {
		t.Fatalf("redirect = %s, want /sign-in?error=%s", loc, code)
	}
}
