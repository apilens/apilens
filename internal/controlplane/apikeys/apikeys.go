// Package apikeys issues and verifies project-scoped ingest keys.
//
// Keys look like "apl_live_<43 base64url chars>" so secret scanners can spot
// leaks; legacy "apilens_..." keys from v1 are still accepted. Only the
// SHA-256 hex of the full key is stored. Verification is on the ingest hot
// path, so results are cached in-process (positive and negative) and
// invalidated across processes through Valkey pub/sub.
package apikeys

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/hashicorp/golang-lru/v2/expirable"
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"
	"golang.org/x/sync/singleflight"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/platform/authn"
)

const (
	// Prefix marks keys issued by v2.
	Prefix = "apl_live_"
	// BrowserPrefix marks browser keys (scope rum, ADR 0019): public keys
	// that ship in a web page.
	BrowserPrefix = "apl_pub_"
	// LegacyPrefix marks keys issued by v1 (Django).
	LegacyPrefix = "apilens_"
	// DisplayPrefixLen is how much of a key is kept in clear for display.
	DisplayPrefixLen = 16
	// InvalidateChannel is the Valkey channel carrying revoked key hashes.
	InvalidateChannel = "apilens:apikeys:invalidate"

	maxKeyLen = 256

	// lookupTimeout bounds one shared key lookup. It runs detached from the
	// caller that started it, so it needs a deadline of its own.
	lookupTimeout = 5 * time.Second
)

// ErrInvalidKey is returned for unknown, revoked, expired or malformed keys.
var ErrInvalidKey = errors.New("apikeys: invalid key")

// ErrProjectDeleted is returned for a key of a deleted project (scheduled
// for purge). It wraps ErrInvalidKey, so callers that only know that error
// still refuse the key; ingest answers 403 project_deleted for it.
var ErrProjectDeleted = fmt.Errorf("%w: project deleted", ErrInvalidKey)

// Principal is what a valid key authorises.
type Principal struct {
	KeyID       uuid.UUID
	ProjectID   uuid.UUID
	ProjectSlug string
	OrgID       uuid.UUID
	Scopes      []string
	// AppIDs limits the key to these apps; nil allows every app.
	AppIDs []uuid.UUID
	// RateLimitPerMinute caps the records ingest accepts with this key per
	// minute; 0: no per-key limit.
	RateLimitPerMinute int
	// Environments limits the key to these environment names; nil allows
	// every environment.
	Environments []string
	// ExpiresAt is when the key stops working; nil if never. The verifier
	// checks it on every use, so a cached key (for example one rotated with
	// an overlap window) is rejected from that moment, not a cache cycle
	// later.
	ExpiresAt *time.Time
	// ProjectPaused: ingest is paused for the key's project; the edge
	// refuses the key with 403 project_paused (the query role does not).
	ProjectPaused bool
	// AllowedOrigins are the origins a browser key (scope rum) accepts
	// events from, as NormalizeOrigins returns them; nil for other keys.
	AllowedOrigins []string
	// QuotaRecordsPerMinute and QuotaBytesPerDay are the project's own
	// ingest quotas (projects.quota_*); nil uses the install default
	// (ingest.quota.*), 0 means unlimited. They change at most a key cache
	// TTL late, or at once with Valkey invalidation.
	QuotaRecordsPerMinute *int64
	QuotaBytesPerDay      *int64
}

// AllowsEnvironment reports whether the key may send data for env, the
// normalised environment name of a record.
func (p Principal) AllowsEnvironment(env string) bool {
	return p.Environments == nil || slices.Contains(p.Environments, env)
}

// CanCreateApps reports whether ingest may create apps from the app names
// this key's data carries: the key has the apps:create scope and is not
// limited to some apps.
func (p Principal) CanCreateApps() bool { return p.AppIDs == nil && p.HasScope(ScopeAppsCreate) }

// HasScope reports whether the key carries scope.
func (p Principal) HasScope(scope string) bool {
	for _, s := range p.Scopes {
		if s == scope {
			return true
		}
	}
	return false
}

// Authn returns the key as the principal shared with session callers.
func (p Principal) Authn() authn.Principal {
	return authn.Principal{
		Kind:      authn.KindAPIKey,
		KeyID:     p.KeyID,
		ProjectID: p.ProjectID,
		OrgID:     p.OrgID,
		Scopes:    p.Scopes,
	}
}

// Generate returns a new raw key, its display prefix and its storage hash.
func Generate() (raw, prefix, hash string, err error) { return generate(Prefix) }

// GenerateBrowser is Generate for a browser key (BrowserPrefix).
func GenerateBrowser() (raw, prefix, hash string, err error) { return generate(BrowserPrefix) }

// generateFor returns a new key of the kind scopes describe.
func generateFor(scopes []string) (raw, prefix, hash string, err error) {
	if IsBrowser(scopes) {
		return GenerateBrowser()
	}
	return Generate()
}

func generate(kind string) (raw, prefix, hash string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", "", fmt.Errorf("apikeys: entropy: %w", err)
	}
	raw = kind + base64.RawURLEncoding.EncodeToString(buf)
	return raw, raw[:DisplayPrefixLen], Hash(raw), nil
}

// Hash returns the storage hash of a raw key.
func Hash(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// WellFormed is a cheap pre-check that rejects obvious garbage before any
// hashing or lookup.
func WellFormed(raw string) bool {
	if len(raw) < 20 || len(raw) > maxKeyLen {
		return false
	}
	return strings.HasPrefix(raw, Prefix) || strings.HasPrefix(raw, BrowserPrefix) || strings.HasPrefix(raw, LegacyPrefix)
}

// Lookup is the subset of the store the verifier needs.
type Lookup interface {
	GetActiveAPIKeyByHash(ctx context.Context, keyHash string) (db.GetActiveAPIKeyByHashRow, error)
	TouchAPIKey(ctx context.Context, arg db.TouchAPIKeyParams) error
}

// MaxSDKLen bounds the SDK name and version recorded as a key's last use.
const MaxSDKLen = 128

// Use describes the ingest request a key is verified for. It is recorded
// with last_used_at, under the same throttle.
type Use struct {
	// SDK is the SDK name and version, e.g. "apilenss/0.5.0"; "" if unknown.
	SDK string
	// IP is the client address; the zero Addr when it is not recorded
	// (ingest.record_key_ip false).
	IP netip.Addr
}

type useKey struct{}

// WithUse returns a context that makes Verify record u as the key's last
// use. Without it (the query role) only last_used_at is recorded.
func WithUse(ctx context.Context, u Use) context.Context {
	return context.WithValue(ctx, useKey{}, u)
}

// Options configures the verifier cache.
type Options struct {
	Size        int
	TTL         time.Duration
	NegativeTTL time.Duration
	// TouchInterval bounds how often last_used_at is written per key.
	TouchInterval time.Duration
}

type entry struct {
	principal Principal
	valid     bool
	// deleted: the key is unrevoked but its project is deleted (negative
	// cache only).
	deleted bool
}

// err is the error Verify answers for an invalid entry.
func (e entry) err() error {
	if e.deleted {
		return ErrProjectDeleted
	}
	return ErrInvalidKey
}

// Verifier resolves raw keys to principals with caching.
type Verifier struct {
	lookup   Lookup
	logger   *slog.Logger
	positive *expirable.LRU[string, entry]
	negative *expirable.LRU[string, entry]
	group    singleflight.Group
	// gen counts invalidations: a lookup caches its answer only when none
	// happened while it read, so a stale read can never undo one.
	gen atomic.Uint64

	touchMu       sync.Mutex
	lastTouch     map[uuid.UUID]time.Time
	touchInterval time.Duration

	hits, misses prometheus.Counter
}

// NewVerifier builds a Verifier. reg may be nil.
func NewVerifier(lookup Lookup, opts Options, logger *slog.Logger, reg prometheus.Registerer) *Verifier {
	if opts.TouchInterval <= 0 {
		opts.TouchInterval = 5 * time.Minute
	}
	v := &Verifier{
		lookup:        lookup,
		logger:        logger,
		positive:      expirable.NewLRU[string, entry](opts.Size, nil, opts.TTL),
		negative:      expirable.NewLRU[string, entry](max(opts.Size/10, 1000), nil, opts.NegativeTTL),
		lastTouch:     map[uuid.UUID]time.Time{},
		touchInterval: opts.TouchInterval,
		hits:          prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_apikey_cache_hits_total", Help: "API key verifications served from cache."}),
		misses:        prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_apikey_cache_misses_total", Help: "API key verifications that hit the database."}),
	}
	if reg != nil {
		reg.MustRegister(v.hits, v.misses)
	}
	return v
}

// Verify resolves raw to a Principal or returns ErrInvalidKey.
func (v *Verifier) Verify(ctx context.Context, raw string) (Principal, error) {
	if !WellFormed(raw) {
		return Principal{}, ErrInvalidKey
	}
	hash := Hash(raw)
	if e, ok := v.positive.Get(hash); ok {
		v.hits.Inc()
		if e.principal.expired(time.Now()) {
			v.positive.Remove(hash)
			return Principal{}, ErrInvalidKey
		}
		v.touch(ctx, e.principal.KeyID)
		return e.principal, nil
	}
	if e, ok := v.negative.Get(hash); ok {
		v.hits.Inc()
		return Principal{}, e.err()
	}
	v.misses.Inc()

	// The lookup is shared by every caller of the same key: it must not run
	// under the context of whichever came first, or that caller hanging up
	// would fail all the others. Each caller still stops waiting when its
	// own context ends.
	ch := v.group.DoChan(hash, func() (any, error) {
		lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), lookupTimeout)
		defer cancel()
		gen := v.gen.Load()
		row, err := v.lookup.GetActiveAPIKeyByHash(lctx, hash)
		fresh := v.gen.Load() == gen
		if errors.Is(err, pgx.ErrNoRows) {
			if fresh {
				v.negative.Add(hash, entry{})
			}
			return entry{}, nil
		}
		if err != nil {
			return entry{}, err
		}
		if row.ProjectDeleted {
			e := entry{deleted: true}
			if fresh {
				v.negative.Add(hash, e)
			}
			return e, nil
		}
		e := entry{valid: true, principal: Principal{
			KeyID: row.ID, ProjectID: row.ProjectID, ProjectSlug: row.ProjectSlug,
			OrgID: row.OrgID, Scopes: row.Scopes, AppIDs: row.AppIds, Environments: row.Environments, ExpiresAt: row.ExpiresAt,
			AllowedOrigins: row.AllowedOrigins,
			ProjectPaused:  row.ProjectPaused,
		}}
		if row.RateLimitPerMinute != nil {
			e.principal.RateLimitPerMinute = int(*row.RateLimitPerMinute)
		}
		if row.QuotaRecordsPerMinute != nil {
			n := int64(*row.QuotaRecordsPerMinute)
			e.principal.QuotaRecordsPerMinute = &n
		}
		e.principal.QuotaBytesPerDay = row.QuotaBytesPerDay
		if fresh {
			v.positive.Add(hash, e)
		}
		return e, nil
	})
	var res any
	var err error
	select {
	case r := <-ch:
		res, err = r.Val, r.Err
	case <-ctx.Done():
		err = ctx.Err()
	}
	if err != nil {
		// Datastore trouble is not the caller's fault: surface it so the
		// edge answers 503 (retryable) rather than 401.
		return Principal{}, fmt.Errorf("apikeys: lookup: %w", err)
	}
	e := res.(entry)
	if !e.valid {
		return Principal{}, e.err()
	}
	v.touch(ctx, e.principal.KeyID)
	return e.principal, nil
}

// expired reports whether the key has stopped working at now.
func (p Principal) expired(now time.Time) bool {
	return p.ExpiresAt != nil && !p.ExpiresAt.After(now)
}

// Invalidate drops a key hash from both caches (called on revocation, when
// the key's project is deleted or restored, and when a Valkey invalidation
// message arrives).
// A lookup in flight meanwhile does not cache its (possibly stale) answer, and
// later calls do not join it.
func (v *Verifier) Invalidate(hash string) {
	v.gen.Add(1)
	v.group.Forget(hash)
	v.positive.Remove(hash)
	v.negative.Remove(hash)
}

// touch records last use, with the Use in ctx if any, at most once per
// TouchInterval per key, off the request path.
func (v *Verifier) touch(ctx context.Context, id uuid.UUID) {
	now := time.Now()
	v.touchMu.Lock()
	last, seen := v.lastTouch[id]
	if seen && now.Sub(last) < v.touchInterval {
		v.touchMu.Unlock()
		return
	}
	v.lastTouch[id] = now
	v.touchMu.Unlock()
	arg := db.TouchAPIKeyParams{ID: id}
	if u, ok := ctx.Value(useKey{}).(Use); ok {
		arg.RecordUse = true
		if sdk := strings.TrimSpace(u.SDK); sdk != "" {
			if len(sdk) > MaxSDKLen {
				sdk = strings.ToValidUTF8(sdk[:MaxSDKLen], "")
			}
			arg.Sdk = &sdk
		}
		if u.IP.IsValid() {
			ip := u.IP
			arg.Ip = &ip
		}
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := v.lookup.TouchAPIKey(ctx, arg); err != nil {
			v.logger.Warn("failed to record api key use", "key_id", id, "error", err)
		}
	}()
}
