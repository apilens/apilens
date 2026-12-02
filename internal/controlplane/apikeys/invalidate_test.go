package apikeys

import (
	"context"
	"sync"
	"testing"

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
// answer is not cached, so the next use reads the change (P8.3 review: the
// LLM content switches and pauses must not be undone by a racing lookup).
func TestInvalidateDuringLookupIsNotUndone(t *testing.T) {
	raw, _, hash, _ := Generate()
	g := &gatedLookup{
		fakeLookup: fakeLookup{keys: map[string]db.GetActiveAPIKeyByHashRow{hash: {Scopes: []string{"ingest"}, StoreLlmContent: true}}},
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
	// The switch goes off, then its invalidation arrives, all before the read returns.
	g.fakeLookup.mu.Lock()
	row := g.keys[hash]
	row.StoreLlmContent = false
	g.keys[hash] = row
	g.fakeLookup.mu.Unlock()
	v.Invalidate(hash)
	close(g.release)
	<-done
	p, err := v.Verify(context.Background(), raw)
	if err != nil || p.StoreLlmContent {
		t.Fatalf("after the invalidation: StoreLlmContent = %v, %v; the stale lookup was cached", p.StoreLlmContent, err)
	}
}
