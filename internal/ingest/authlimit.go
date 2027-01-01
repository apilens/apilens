package ingest

import (
	"net/http"
	"net/netip"
	"sync"
	"time"

	"github.com/apilens/apilens/internal/platform/config"
)

// ReasonAuthFailuresPerIP is the reason label of the calls refused because
// their client IP sent too many unknown API keys (ingest.auth_failures_per_ip).
const ReasonAuthFailuresPerIP = "auth_failures_per_ip"

// CodeTooManyAuthFailures is the error code (429) of a call refused by
// ingest.auth_failures_per_ip.
const CodeTooManyAuthFailures = "too_many_auth_failures"

// ipBucketKeys bounds the in-process bucket map. When it is full, buckets
// that have refilled are dropped first; a full map of empty buckets is
// cleared, which at worst lets a very wide flood through once.
const ipBucketKeys = 100_000

// ipBuckets is a token bucket per client IP, kept in this process: Limit
// tokens refilled linearly over Window, starting full. It guards the key
// lookup, a per-process cost, so the buckets need not be shared through
// Valkey, and checking one costs no round trip.
type ipBuckets struct {
	capacity float64
	perToken time.Duration // refill time of one token

	mu      sync.Mutex
	buckets map[string]ipBucket
}

type ipBucket struct {
	tokens float64
	at     time.Time
}

// newIPBuckets returns the buckets of r; nil when r disables them.
func newIPBuckets(r config.RateLimit) *ipBuckets {
	if r.Limit <= 0 || r.Window <= 0 {
		return nil
	}
	return &ipBuckets{
		capacity: float64(r.Limit),
		perToken: r.Window / time.Duration(r.Limit),
		buckets:  map[string]ipBucket{},
	}
}

// level is b refilled up to now.
func (b *ipBuckets) level(bk ipBucket, now time.Time) float64 {
	if elapsed := now.Sub(bk.at); elapsed > 0 {
		bk.tokens += float64(elapsed) / float64(b.perToken)
	}
	return min(bk.tokens, b.capacity)
}

// wait reports how long key has to wait for a token; zero when it has one.
func (b *ipBuckets) wait(key string, now time.Time) time.Duration {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	bk, ok := b.buckets[key]
	b.mu.Unlock()
	if !ok {
		return 0
	}
	tokens := b.level(bk, now)
	if tokens >= 1 {
		return 0
	}
	return time.Duration((1 - tokens) * float64(b.perToken))
}

// take spends one token of key (down to zero).
func (b *ipBuckets) take(key string, now time.Time) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	bk, ok := b.buckets[key]
	tokens := b.capacity
	if ok {
		tokens = b.level(bk, now)
	} else if len(b.buckets) >= ipBucketKeys {
		b.sweep(now)
	}
	b.buckets[key] = ipBucket{tokens: max(tokens-1, 0), at: now}
}

// sweep drops the buckets that have refilled, or every bucket when none has.
func (b *ipBuckets) sweep(now time.Time) {
	for k, bk := range b.buckets {
		if b.level(bk, now) >= b.capacity {
			delete(b.buckets, k)
		}
	}
	if len(b.buckets) >= ipBucketKeys {
		clear(b.buckets)
	}
}

// ipBucketKey groups IPv6 clients by /64, the smallest block a host usually
// controls, so rotating addresses inside it does not reset the bucket.
func ipBucketKey(ip netip.Addr) string {
	if !ip.IsValid() {
		return "unknown"
	}
	if ip.Is6() {
		p, _ := ip.Prefix(64)
		return p.String()
	}
	return ip.String()
}

// WithClientIP sets how the client IP of a call is resolved for the per-IP
// limits, e.g. (*ratelimit.Limiter).RequestIP, which believes
// X-Forwarded-For from trusted proxies only. The default is the TCP peer.
func (e *Edge) WithClientIP(f func(*http.Request) netip.Addr) *Edge {
	e.clientIP = f
	return e
}

// authGate refuses a call with 429 when its client IP has used up its
// budget of unknown keys, before the key is looked up. It returns the
// bucket key for authFailed.
func (e *Edge) authGate(r *http.Request) (string, *apiError) {
	if e.authFailures == nil {
		return "", nil
	}
	ip := ipBucketKey(e.clientIP(r))
	if wait := e.authFailures.wait(ip, e.now()); wait > 0 {
		e.rejected.WithLabelValues(ReasonAuthFailuresPerIP).Inc()
		return ip, &apiError{
			status:     http.StatusTooManyRequests,
			Code:       CodeTooManyAuthFailures,
			Detail:     "Too many requests with an invalid API key from this address, retry later",
			retryAfter: max(wait, time.Second),
		}
	}
	return ip, nil
}

// authFailed charges an unknown key to the client IP's bucket.
func (e *Edge) authFailed(ip string) {
	e.authFailures.take(ip, e.now())
}
