package ingest

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/platform/config"
)

// countingVerifier is fakeVerifier counting the lookups it serves.
type countingVerifier struct{ calls atomic.Int32 }

func (c *countingVerifier) Verify(ctx context.Context, raw string) (apikeys.Principal, error) {
	c.calls.Add(1)
	return fakeVerifier{}.Verify(ctx, raw)
}

func newAuthLimitedEdge(t *testing.T, v Verifier, limit int) (*Edge, http.Handler, *time.Time) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000,
		AuthFailuresPerIP: config.RateLimit{Limit: limit, Window: time.Minute}}
	e := New(v, fakeApps{}, &fakeSink{}, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	now := fixedNow
	e.now = func() time.Time { return now }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, mux, &now
}

func postFrom(t *testing.T, h http.Handler, remote, key string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/requests", strings.NewReader(validRequest))
	req.RemoteAddr = remote
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-API-Key", key)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

const badKey = "apl_live_BADKEYBADKEYBADKEYBADKEYBADKEYBADKEYBADKE"

// Once an IP has sent its budget of unknown keys, its calls get 429 before
// the key is looked up; other IPs are not affected, and the bucket refills.
func TestAuthFailuresPerIPStopLookups(t *testing.T) {
	v := &countingVerifier{}
	_, h, now := newAuthLimitedEdge(t, v, 3)
	for i := range 3 {
		if rec := postFrom(t, h, "198.51.100.7:1000", badKey, nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("failure %d: got %d %s, want 401", i+1, rec.Code, rec.Body)
		}
	}
	rec := postFrom(t, h, "198.51.100.7:1001", badKey, nil)
	if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), CodeTooManyAuthFailures) {
		t.Fatalf("over the budget: got %d %s, want 429 %s", rec.Code, rec.Body, CodeTooManyAuthFailures)
	}
	if ra := rec.Header().Get("Retry-After"); ra != "20" {
		t.Errorf("Retry-After = %q, want 20 (one token of 3 per minute)", ra)
	}
	if n := v.calls.Load(); n != 3 {
		t.Fatalf("lookups = %d, want 3: the refused call must not reach the verifier", n)
	}
	// The IP is refused whatever key it sends until a token is back.
	if rec := postFrom(t, h, "198.51.100.7:1002", testKey, nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("valid key from the limited IP: got %d, want 429", rec.Code)
	}
	if rec := postFrom(t, h, "203.0.113.50:1000", badKey, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("other IP: got %d, want 401", rec.Code)
	}
	*now = now.Add(20 * time.Second)
	if rec := postFrom(t, h, "198.51.100.7:1003", testKey, nil); rec.Code != http.StatusOK {
		t.Fatalf("after a refill: got %d %s, want 200", rec.Code, rec.Body)
	}
	// A valid key spends nothing.
	if rec := postFrom(t, h, "198.51.100.7:1004", testKey, nil); rec.Code != http.StatusOK {
		t.Fatalf("second valid call: got %d %s, want 200", rec.Code, rec.Body)
	}
}

// IPv6 clients share a bucket per /64; a missing key costs no lookup and
// is not charged.
func TestAuthFailuresPerIPBucketsAndMissingKey(t *testing.T) {
	v := &countingVerifier{}
	_, h, _ := newAuthLimitedEdge(t, v, 1)
	for range 3 {
		if rec := postFrom(t, h, "198.51.100.8:1", "", nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("missing key: got %d, want 401", rec.Code)
		}
	}
	if rec := postFrom(t, h, "[2001:db8:1:2::1]:1", badKey, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("first v6 failure: got %d, want 401", rec.Code)
	}
	if rec := postFrom(t, h, "[2001:db8:1:2::ffff]:1", badKey, nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("same /64: got %d, want 429", rec.Code)
	}
	if rec := postFrom(t, h, "198.51.100.8:1", badKey, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("v4 client after missing keys: got %d, want 401 (missing keys are free)", rec.Code)
	}
}

// With a client-IP resolver that believes a trusted proxy, clients behind
// it get buckets of their own; browser keys share the same limit.
func TestAuthFailuresPerIPUsesClientIP(t *testing.T) {
	e, h, _ := newAuthLimitedEdge(t, rumVerifier{}, 1)
	e.WithClientIP(func(r *http.Request) netip.Addr {
		if ip, err := netip.ParseAddr(r.Header.Get("X-Forwarded-For")); err == nil {
			return ip
		}
		return peerIP(r.RemoteAddr)
	})
	proxy := "10.0.0.2:443"
	if rec := postFrom(t, h, proxy, badKey, map[string]string{"X-Forwarded-For": "198.51.100.1"}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("client 1: got %d, want 401", rec.Code)
	}
	if rec := postFrom(t, h, proxy, badKey, map[string]string{"X-Forwarded-For": "198.51.100.2"}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("client 2 behind the same proxy: got %d, want 401", rec.Code)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/rum?key="+strings.Replace(rumTestKey, "TEST", "NOPE", 1), strings.NewReader(`{}`))
	req.RemoteAddr = proxy
	req.Header.Set("X-Forwarded-For", "198.51.100.1")
	req.Header.Set("Origin", rumTestOrigin)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("browser key from client 1: got %d %s, want 429", rec.Code, rec.Body)
	}
}

func TestIPBucketsSweepWhenFull(t *testing.T) {
	b := newIPBuckets(config.RateLimit{Limit: 2, Window: time.Minute})
	now := fixedNow
	for i := range ipBucketKeys {
		b.take(netip.AddrFrom4([4]byte{10, byte(i >> 16), byte(i >> 8), byte(i)}).String(), now)
	}
	b.take("fresh", now.Add(time.Minute)) // every other bucket has refilled by then
	if n := len(b.buckets); n != 1 {
		t.Fatalf("buckets after the sweep = %d, want 1", n)
	}
	if newIPBuckets(config.RateLimit{}) != nil {
		t.Fatal("a zero limit must disable the buckets")
	}
}
