package apikeys

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// gatedLookup answers its first lookup only once release is closed, with the
// row as it was when the lookup started, as a read racing a change does.
type gatedLookup struct {
	fakeLookup
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (g *gatedLookup) GetActiveAPIKeyByHash(ctx context.Context, h string) (db.GetActiveAPIKeyByHashRow, error) {
	g.fakeLookup.mu.Lock()
	row := g.keys[h]
	g.fakeLookup.mu.Unlock()
	first := false
	g.once.Do(func() { first = true })
	if first {
		close(g.started)
		<-g.release
		g.calls.Add(1)
		return row, nil
	}
	return g.fakeLookup.GetActiveAPIKeyByHash(ctx, h)
}

// An invalidation that lands while a lookup is in flight wins: the stale
// answer is not cached, so the next use reads the change (a pause must not
// be undone by a racing lookup).
func TestInvalidateDuringLookupIsNotUndone(t *testing.T) {
	raw, _, hash, _ := Generate()
	g := &gatedLookup{
		fakeLookup: fakeLookup{keys: map[string]db.GetActiveAPIKeyByHashRow{hash: {Scopes: []string{"ingest"}}}},
		started:    make(chan struct{}), release: make(chan struct{}),
	}
	v := newVerifier(&g.fakeLookup)
	v.lookup = g
	done := make(chan Principal)
	go func() {
		p, _ := v.Verify(context.Background(), raw)
		done <- p
	}()
	<-g.started
	// The project is paused, then its invalidation arrives, all before the read returns.
	g.fakeLookup.mu.Lock()
	row := g.keys[hash]
	row.ProjectPaused = true
	g.keys[hash] = row
	g.fakeLookup.mu.Unlock()
	v.Invalidate(hash)
	close(g.release)
	<-done
	p, err := v.Verify(context.Background(), raw)
	if err != nil || !p.ProjectPaused {
		t.Fatalf("after the invalidation: ProjectPaused = %v, %v; the stale lookup was cached", p.ProjectPaused, err)
	}
}

// ctxLookup fails a lookup whose context ends before release is closed, as
// the database driver does when its caller goes away.
type ctxLookup struct {
	fakeLookup
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (c *ctxLookup) GetActiveAPIKeyByHash(ctx context.Context, h string) (db.GetActiveAPIKeyByHashRow, error) {
	c.once.Do(func() { close(c.started) })
	select {
	case <-c.release:
	case <-ctx.Done():
		return db.GetActiveAPIKeyByHashRow{}, ctx.Err()
	}
	return c.fakeLookup.GetActiveAPIKeyByHash(ctx, h)
}

// The first caller of a shared lookup hanging up fails only that caller:
// the callers waiting on the same lookup still get the key.
func TestVerifyFirstCallerCancelDoesNotFailWaiters(t *testing.T) {
	raw, _, hash, _ := Generate()
	c := &ctxLookup{
		fakeLookup: fakeLookup{keys: map[string]db.GetActiveAPIKeyByHashRow{hash: {Scopes: []string{"ingest"}}}},
		started:    make(chan struct{}), release: make(chan struct{}),
	}
	v := newVerifier(&c.fakeLookup)
	v.lookup = c

	firstCtx, cancelFirst := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() {
		_, err := v.Verify(firstCtx, raw)
		first <- err
	}()
	<-c.started
	waiters := make(chan error, 5)
	for range 5 {
		go func() {
			_, err := v.Verify(context.Background(), raw)
			waiters <- err
		}()
	}
	time.Sleep(20 * time.Millisecond) // let the waiters join the lookup
	cancelFirst()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatalf("first caller: err = %v, want context.Canceled", err)
	}
	close(c.release)
	for range 5 {
		if err := <-waiters; err != nil {
			t.Fatalf("waiter failed after the first caller left: %v", err)
		}
	}
	if n := c.calls.Load(); n != 1 {
		t.Fatalf("lookups = %d, want 1 (the waiters shared it)", n)
	}
}
