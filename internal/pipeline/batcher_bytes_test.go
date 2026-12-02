package pipeline

import (
	"context"
	"testing"
	"time"
)

// A batcher with a size function flushes once BatchBytes are buffered, well
// before BatchSize rows: large rows never make one oversized insert.
func TestBatcherFlushesByBytes(t *testing.T) {
	rec := &recordingInserter{}
	o := opts()
	o.BatchSize, o.BatchBytes, o.FlushInterval, o.WaitForFlush = 1000, 100, time.Hour, false
	b := NewBatcher("t", rec.insert, o, discard, NewMetrics(nil)).WithSize(func(n int) int { return n })
	stop := start(t, b)
	for range 3 {
		if err := b.Submit(context.Background(), []int{60}); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(2 * time.Second)
	for rec.total() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := rec.total(); got != 2 {
		t.Fatalf("flushed %d rows before the interval, want 2 (120 bytes >= 100)", got)
	}
	stop()
}

// The content batcher acks on flush whatever the sink's ack mode, and keeps
// few submissions queued, so a blob is remembered as written only once it
// is stored and queued content stays bounded.
func TestContentBatcherOptions(t *testing.T) {
	o := contentOpts(BatcherOptions{QueueSize: 10_000, WaitForFlush: false})
	if !o.WaitForFlush || o.BatchBytes != 8<<20 || o.QueueSize != 16 {
		t.Fatalf("content options = %+v", o)
	}
	r := LlmContentRow{Path: "/x", Hashes: []string{"h"}, Blobs: []LlmContentBlob{{Hash: "h", Message: "0123456789"}}}
	if got := LlmContentBytes(r); got != 2+256+1+1+10 {
		t.Errorf("LlmContentBytes = %d", got)
	}
}
