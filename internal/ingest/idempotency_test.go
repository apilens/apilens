package ingest

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/platform/config"
)

// memIdempotency is an in-memory IdempotencyStore.
type memIdempotency struct {
	mu   sync.Mutex
	keys map[string][]byte // nil value: pending
	err  error
}

func (m *memIdempotency) Claim(_ context.Context, key string) (bool, []byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return false, nil, m.err
	}
	v, ok := m.keys[key]
	if !ok {
		m.keys[key] = nil
		return true, nil, nil
	}
	if v == nil {
		return false, nil, ErrIdempotencyPending
	}
	return false, v, nil
}

func (m *memIdempotency) Complete(_ context.Context, key string, response []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.keys[key] = response
	return nil
}

func (m *memIdempotency) Release(_ context.Context, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.keys, key)
	return nil
}

func newIdempotentEdge(t *testing.T, sink *fakeSink, store IdempotencyStore) http.Handler {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil).WithIdempotency(store)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return mux
}

func TestIdempotencyKeyStoresABatchOnce(t *testing.T) {
	sink := &fakeSink{}
	h := newIdempotentEdge(t, sink, &memIdempotency{keys: map[string][]byte{}})
	key := map[string]string{IdempotencyHeader: "batch-1"}

	first := post(t, h, "/v1/requests", validRequest, key)
	again := post(t, h, "/v1/requests", validRequest, key)
	if first.Code != http.StatusOK || again.Code != http.StatusOK {
		t.Fatalf("codes = %d, %d; want 200 twice", first.Code, again.Code)
	}
	if again.Body.String() != first.Body.String() || again.Header().Get("Idempotent-Replayed") != "true" {
		t.Fatalf("repeat = %q (replayed %q); want the first response %q", again.Body, again.Header().Get("Idempotent-Replayed"), first.Body)
	}
	if len(sink.requests) != 1 {
		t.Fatalf("stored %d rows, want 1", len(sink.requests))
	}

	// Another key, or no key, is a new batch.
	post(t, h, "/v1/requests", validRequest, map[string]string{IdempotencyHeader: "batch-2"})
	post(t, h, "/v1/requests", validRequest, nil)
	if len(sink.requests) != 3 {
		t.Fatalf("stored %d rows, want 3", len(sink.requests))
	}
}

func TestIdempotencyKeyIsReleasedWhenTheCallFails(t *testing.T) {
	sink := &fakeSink{errs: map[string]error{"requests": errors.New("clickhouse down")}}
	store := &memIdempotency{keys: map[string][]byte{}}
	h := newIdempotentEdge(t, sink, store)
	key := map[string]string{IdempotencyHeader: "batch-1"}
	if rec := post(t, h, "/v1/requests", validRequest, key); rec.Code < 500 {
		t.Fatalf("code = %d, want 5xx", rec.Code)
	}
	sink.errs = nil
	if rec := post(t, h, "/v1/requests", validRequest, key); rec.Code != http.StatusOK {
		t.Fatalf("retry code = %d, want 200", rec.Code)
	}
	if len(sink.requests) != 1 {
		t.Fatalf("stored %d rows, want the retry's 1", len(sink.requests))
	}
}

func TestIdempotencyKeyInFlightConflicts(t *testing.T) {
	sink := &fakeSink{}
	store := &memIdempotency{keys: map[string][]byte{}}
	h := newIdempotentEdge(t, sink, store)
	// Claim the key as if another call held it.
	for k := range map[string]bool{idempotencyKey(testKey, "/v1/requests", "batch-1"): true} {
		store.keys[k] = nil
	}
	rec := post(t, h, "/v1/requests", validRequest, map[string]string{IdempotencyHeader: "batch-1"})
	if rec.Code != http.StatusConflict || rec.Header().Get("Retry-After") != "1" || !strings.Contains(rec.Body.String(), "idempotency_conflict") {
		t.Fatalf("got %d %q Retry-After %q; want 409 idempotency_conflict", rec.Code, rec.Body, rec.Header().Get("Retry-After"))
	}
	if len(sink.requests) != 0 {
		t.Fatalf("stored %d rows, want 0", len(sink.requests))
	}
}

func TestIdempotencyKeyValidationAndFailOpen(t *testing.T) {
	sink := &fakeSink{}
	h := newIdempotentEdge(t, sink, &memIdempotency{keys: map[string][]byte{}})
	if rec := post(t, h, "/v1/requests", validRequest, map[string]string{IdempotencyHeader: "bad key!"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad key code = %d, want 400", rec.Code)
	}
	down := newIdempotentEdge(t, sink, &memIdempotency{keys: map[string][]byte{}, err: errors.New("valkey down")})
	key := map[string]string{IdempotencyHeader: "batch-1"}
	post(t, down, "/v1/requests", validRequest, key)
	post(t, down, "/v1/requests", validRequest, key)
	if len(sink.requests) != 2 {
		t.Fatalf("stored %d rows with the store down, want 2 (fail open)", len(sink.requests))
	}
}

func TestIdempotencyKeysAreScopedByCredentialAndRoute(t *testing.T) {
	a := idempotencyKey("key-a", "/v1/requests", "k")
	if a == idempotencyKey("key-b", "/v1/requests", "k") || a == idempotencyKey("key-a", "/v1/logs", "k") {
		t.Fatal("keys of other credentials or routes collide")
	}
	if strings.Contains(a, "key-a") || !strings.HasPrefix(a, IdempotencyKeyPrefix) {
		t.Fatalf("key %q leaks the credential or lacks the prefix", a)
	}
}
