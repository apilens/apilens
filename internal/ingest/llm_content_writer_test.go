package ingest

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/apilens/apilens/internal/pipeline"
)

// gatedSink holds every content write until gate closes, and records each submission's size.
type gatedSink struct {
	*fakeSink
	gate   chan struct{}
	mu     sync.Mutex
	chunks []int
}

func (s *gatedSink) SubmitLlmContent(ctx context.Context, rows []pipeline.LlmContentRow) error {
	<-s.gate
	n := 0
	for _, r := range rows {
		n += pipeline.LlmContentBytes(r)
	}
	s.mu.Lock()
	s.chunks = append(s.chunks, n)
	s.mu.Unlock()
	return s.fakeSink.SubmitLlmContent(ctx, rows)
}

// The SDK's answer never waits for content: a content write that hangs
// leaves the call accepted at once (so a timeout can never make the SDK
// send the call again), and the content follows.
func TestLlmContentAfterAnswer(t *testing.T) {
	sink := &gatedSink{fakeSink: &fakeSink{}, gate: make(chan struct{})}
	e, h := contentEdge(t, contentVerifier{}, nil)
	e.sink = sink
	done := make(chan int, 1)
	go func() { done <- post(t, h, "/v1/llm-calls", llmContentBody("", chatContent), nil).Code }()
	select {
	case code := <-done:
		if code != http.StatusOK || len(sink.llmCalls) != 1 {
			t.Fatalf("answer %d, calls %d", code, len(sink.llmCalls))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the answer waited for the content write")
	}
	close(sink.gate)
	e.waitLlmContent()
	if len(sink.llmContent) != 1 {
		t.Fatalf("content rows = %d", len(sink.llmContent))
	}
}

func bigContentRow(project uuid.UUID, hash string, size int) *pipeline.LlmContentRow {
	return &pipeline.LlmContentRow{ProjectID: project, Hashes: []string{hash},
		Blobs: []pipeline.LlmContentBlob{{Hash: hash, Message: strings.Repeat("x", size)}}}
}

// Queued content is bounded by bytes: past it, content is dropped and
// counted; and a large batch reaches the sink in chunks of at most 4 MiB.
func TestLlmContentQueueBound(t *testing.T) {
	sink := &gatedSink{fakeSink: &fakeSink{}, gate: make(chan struct{})}
	e, _ := contentEdge(t, contentVerifier{}, nil)
	e.sink = sink
	for i := range 8 {
		e.enqueueLlmContent([]*pipeline.LlmContentRow{bigContentRow(testProject, "h"+string(rune('a'+i)), 10<<20)})
	}
	if got := testutil.ToFloat64(e.llmContent.WithLabelValues("dropped")); got < 1 {
		t.Errorf("dropped = %v, want some past %d MiB", got, llmContentQueueBytes>>20)
	}
	close(sink.gate)
	e.waitLlmContent()
	if q := e.llmWriter.queued.Load(); q != 0 {
		t.Errorf("queued bytes after the writes = %d", q)
	}

	sink = &gatedSink{fakeSink: &fakeSink{}, gate: make(chan struct{})}
	close(sink.gate)
	e.sink = sink
	rows := make([]*pipeline.LlmContentRow, 6)
	for i := range rows {
		rows[i] = bigContentRow(testProject, "c"+string(rune('a'+i)), 1<<20)
	}
	e.enqueueLlmContent(rows)
	e.waitLlmContent()
	if len(sink.chunks) < 2 {
		t.Fatalf("chunks = %v", sink.chunks)
	}
	for _, n := range sink.chunks {
		if n > llmContentChunkBytes {
			t.Errorf("chunk of %d bytes", n)
		}
	}
}

// A blob is remembered as written only once its write succeeded: after a
// failed write the next call writes it again.
func TestLlmBlobsRememberedOnlyWhenStored(t *testing.T) {
	sink := &fakeSink{contentErr: errors.New("clickhouse down")}
	e, h := contentEdge(t, contentVerifier{}, sink)
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-1", chatContent), nil)
	e.waitLlmContent()
	sink.mu.Lock()
	sink.contentErr = nil
	sink.mu.Unlock()
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-2", chatContent), nil)
	e.waitLlmContent()
	if len(sink.llmContent) != 1 || len(sink.llmContent[0].Blobs) != 5 {
		t.Fatalf("rows %d, blobs %d: the failed write's blobs were skipped", len(sink.llmContent), len(sink.llmContent[0].Blobs))
	}
}

// Blobs are stamped with the ingest time plus the skip window, never the
// call's (older) start, so a shared blob outlives every call that names it.
func TestLlmContentBlobTime(t *testing.T) {
	now := fixedNow
	c := &llmContent{Messages: []llmMessage{{Role: "user", Text: "hi"}}}
	old := llmContentRow(pipeline.LlmCallRow{Timestamp: now.Add(-6 * 24 * time.Hour)}, c, now)
	if got, want := old.Blobs[0].At, now.Add(4*llmBlobWindow); !got.Equal(want) {
		t.Errorf("old call's blob at %v, want %v", got, want)
	}
	ahead := now.Add(time.Minute) // a clock ahead, within validTimestamp's skew
	if got := llmContentRow(pipeline.LlmCallRow{Timestamp: ahead}, c, now).Blobs[0].At; !got.Equal(ahead.Add(4 * llmBlobWindow)) {
		t.Errorf("future call's blob at %v", got)
	}
}
