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
