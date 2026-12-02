package ingest

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// switchPolicy is a project's storage switch as the control plane holds it.
type switchPolicy struct {
	mu    sync.Mutex
	store bool
	epoch int64
	reads int
}

func (s *switchPolicy) LlmContentPolicy(_ context.Context, _ uuid.UUID) (bool, int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reads++
	return s.store, s.epoch, nil
}

func (s *switchPolicy) set(store bool, epoch int64) {
	s.mu.Lock()
	s.store, s.epoch = store, epoch
	s.mu.Unlock()
}

// The writer re-checks the switch when it writes: content of a project that
// switched off since its key was cached is dropped (the purge may already
// have run). Back on, messages the purge deleted are written again, though
// the edge wrote them moments before.
func TestLlmContentWriterFollowsTheSwitch(t *testing.T) {
	sink := &fakeSink{}
	e, h := contentEdge(t, contentVerifier{}, sink)
	sw := &switchPolicy{store: true}
	e.WithLlmContentPolicy(sw)
	clock := fixedNow
	e.now = func() time.Time { return clock }

	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-1", chatContent), nil)
	e.waitLlmContent()
	if len(sink.llmContent) != 1 || len(sink.llmContent[0].Blobs) != 5 {
		t.Fatalf("first write: rows %d", len(sink.llmContent))
	}
	// Switched off (the key still says on): nothing more is stored.
	sw.set(false, 1)
	clock = clock.Add(llmPolicyTTL + time.Second)
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-2", chatContent), nil)
	e.waitLlmContent()
	if len(sink.llmContent) != 1 {
		t.Fatalf("content stored after the switch-off: rows %d", len(sink.llmContent))
	}
	// Back on, after the purge: the same messages are written again.
	sw.set(true, 1)
	clock = clock.Add(llmPolicyTTL + time.Second)
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-3", chatContent), nil)
	e.waitLlmContent()
	if len(sink.llmContent) != 2 || len(sink.llmContent[1].Blobs) != 5 {
		t.Fatalf("after switching back on: rows %d, blobs %d (purged messages must be written again)",
			len(sink.llmContent), len(sink.llmContent[len(sink.llmContent)-1].Blobs))
	}
	// The switch is read from a cache, not once per write.
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-4", chatContent), nil)
	e.waitLlmContent()
	if sw.reads != 3 {
		t.Errorf("policy reads = %d, want 3 (one per cache period)", sw.reads)
	}
}
