package inboundfilters

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

type fakeStore struct {
	mu    sync.Mutex
	row   *db.GetInboundFiltersRow
	err   error
	calls int
}

func (s *fakeStore) GetInboundFilters(context.Context, uuid.UUID) (db.GetInboundFiltersRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	if s.err != nil {
		return db.GetInboundFiltersRow{}, s.err
	}
	if s.row == nil {
		return db.GetInboundFiltersRow{}, pgx.ErrNoRows
	}
	return *s.row, nil
}

func (s *fakeStore) set(row *db.GetInboundFiltersRow, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.row, s.err = row, err
}

func TestResolverChangeWithinTTL(t *testing.T) {
	ctx := context.Background()
	project := uuid.New()
	store := &fakeStore{}
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	r := NewResolver(store, time.Minute)
	r.now = func() time.Time { return now }

	match := func(req Request) string {
		t.Helper()
		m, err := r.Matcher(ctx, project)
		if err != nil {
			t.Fatal(err)
		}
		return m.Match(req)
	}

	// Never saved: the defaults.
	if match(Request{Path: "/health"}) != ReasonHealthCheck || match(Request{Path: "/x", IP: "127.0.0.1"}) != "" {
		t.Fatal("defaults")
	}

	// Saved: health checks off, localhost on. Cached until the TTL passes.
	store.set(&db.GetInboundFiltersRow{Localhost: true, Paths: []string{"/internal/*"}}, nil)
	if match(Request{Path: "/health"}) != ReasonHealthCheck {
		t.Fatal("change applied before the TTL")
	}
	now = now.Add(time.Minute)
	if match(Request{Path: "/health"}) != "" || match(Request{Path: "/x", IP: "127.0.0.1"}) != ReasonLocalhost || match(Request{Path: "/internal/a"}) != ReasonPath {
		t.Fatal("change not applied after the TTL")
	}
	if store.calls != 2 {
		t.Errorf("store calls = %d, want 2", store.calls)
	}

	// A failed reload keeps the previous filters.
	store.set(nil, errors.New("postgres down"))
	now = now.Add(time.Minute)
	if match(Request{Path: "/internal/a"}) != ReasonPath {
		t.Fatal("previous filters lost on reload failure")
	}

	// Forget reloads at once.
	store.set(nil, nil)
	r.Forget(project)
	if match(Request{Path: "/health"}) != ReasonHealthCheck {
		t.Fatal("Forget did not reload")
	}
}

func TestResolverErrorWithNothingCached(t *testing.T) {
	r := NewResolver(&fakeStore{err: errors.New("down")}, time.Minute)
	if _, err := r.Matcher(context.Background(), uuid.New()); err == nil {
		t.Fatal("want an error")
	}
}
