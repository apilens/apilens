package inboundfilters

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/singleflight"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// FiltersGetter is the store subset the resolver needs.
type FiltersGetter interface {
	GetInboundFilters(ctx context.Context, projectID uuid.UUID) (db.GetInboundFiltersRow, error)
}

type cachedMatcher struct {
	m        *Matcher
	loadedAt time.Time
}

// Resolver serves the compiled filters of each project from an in-process
// cache refreshed every ttl (ingest.app_cache_ttl), so a change reaches every
// edge within one TTL and the ingest path never waits on Postgres for a
// cached project.
type Resolver struct {
	store FiltersGetter
	ttl   time.Duration
	now   func() time.Time

	mu    sync.RWMutex
	cache map[uuid.UUID]cachedMatcher
	group singleflight.Group
}

// NewResolver builds a resolver.
func NewResolver(store FiltersGetter, ttl time.Duration) *Resolver {
	return &Resolver{store: store, ttl: ttl, now: time.Now, cache: map[uuid.UUID]cachedMatcher{}}
}

// Matcher returns the compiled filters of projectID: the saved ones, or the
// defaults when the project never saved any. When reloading an expired entry
// fails the previous one is kept; with nothing cached the error is returned.
func (r *Resolver) Matcher(ctx context.Context, projectID uuid.UUID) (*Matcher, error) {
	r.mu.RLock()
	cached, ok := r.cache[projectID]
	r.mu.RUnlock()
	if ok && r.now().Sub(cached.loadedAt) < r.ttl {
		return cached.m, nil
	}
	v, err, _ := r.group.Do(projectID.String(), func() (any, error) {
		return r.load(ctx, projectID)
	})
	if err != nil {
		if ok {
			return cached.m, nil
		}
		return nil, err
	}
	return v.(*Matcher), nil
}

// Forget drops the cached filters of projectID, so this process applies a
// change at once.
func (r *Resolver) Forget(projectID uuid.UUID) {
	r.mu.Lock()
	delete(r.cache, projectID)
	r.mu.Unlock()
}

func (r *Resolver) load(ctx context.Context, projectID uuid.UUID) (*Matcher, error) {
	f := Defaults()
	row, err := r.store.GetInboundFilters(ctx, projectID)
	switch {
	case err == nil:
		f = fromRow(row)
	case !errors.Is(err, pgx.ErrNoRows):
		return nil, fmt.Errorf("inbound filters: get: %w", err)
	}
	m, err := Compile(f)
	if err != nil {
		return nil, fmt.Errorf("inbound filters: compile: %w", err)
	}
	r.mu.Lock()
	r.cache[projectID] = cachedMatcher{m: m, loadedAt: r.now()}
	r.mu.Unlock()
	return m, nil
}

func fromRow(row db.GetInboundFiltersRow) Filters {
	return Filters{HealthChecks: row.HealthChecks, Bots: row.Bots, Localhost: row.Localhost, Paths: orEmpty(row.Paths), IPs: orEmpty(row.Ips)}
}

func orEmpty(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}
